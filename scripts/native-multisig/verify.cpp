#include "attestation_network.h"
#include "database.h"
#include "db_base.h"
#include "disposable_runner.h"
#include "registered_wallet.h"
#include "verify_process_txn.h"
#include "wallet_registry.h"

#include <filesystem>
#include <fstream>
#include <iterator>

namespace {
void require(bool ok, const std::string& reason) {
    if (!ok) throw std::runtime_error(reason);
}

std::string read_bytes(const std::filesystem::path& path) {
    std::ifstream file(path, std::ios::binary);
    require(file.is_open(), "Missing fixture: " + path.string());
    return {std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
}

template <typename T>
T read_transaction(const std::filesystem::path& path) {
    T txn;
    const auto bytes = read_bytes(path);
    require(txn.ParseFromString(bytes) && txn.SerializeAsString() == bytes,
            "Noncanonical or malformed protobuf: " + path.string());
    return txn;
}

void verify_at(const kal_validator::Block& block) {
    const auto status = verify_txns::verify_block_txns(block);
    require(status.ok(), status.read_status());
}

void check_deadline(kal_validator::Block block, const kal_txn::BaseTXN& base) {
    require(base.has_timestamp() && base.has_expires_at() &&
            base.expires_at().seconds() - base.timestamp().seconds() == 3 * 86400 &&
            base.timestamp().nanos() == 123456789 && base.expires_at().nanos() == 987654321,
            "Expected a three-day signed window with both nanosecond fields preserved");
    auto* header = block.mutable_block_header();
    header->set_version(200044);
    *header->mutable_timestamp() = base.expires_at();
    verify_at(block);
    header->mutable_timestamp()->set_nanos(base.expires_at().nanos() + 1);
    require(!verify_txns::verify_block_txns(block).ok(), "Validator accepted a transaction one nanosecond late");
    *header->mutable_timestamp() = base.expires_at();
    header->set_version(200042);
    require(!verify_txns::verify_block_txns(block).ok(), "Historical validator version accepted v47 expiry");
}

void register_wallet(const kal_txn::WalletRegistration& txn) {
    const auto record = registered_wallet::registration(txn, wallet_registry::parent);
    require(record.has_value(), "Validator rejected a JavaScript wallet registration");
    std::string redo, error;
    {
        database::ExecutionOverlay state;
        require(wallet_registry::insert(txn.base().public_key().wallet_address(), *record),
                "Cannot stage verified registry record");
        redo = state.export_batch();
    }
    require(database::apply_record(redo, error), error);
}

void verify(const std::string& directory) {
    const std::filesystem::path files(directory);
    open_dbs();
    std::string error;
    require(attestation_network::initialize(false, DATA_DIR, {}, false, error) &&
            attestation_network::bind_signature_chain_id(std::string(32, 'G')), "Cannot initialize synthetic chain: " + error);

    const auto registration = read_transaction<kal_txn::WalletRegistration>(files / "policy.pb");
    const auto& policy = registration.policy();
    require(registration.has_policy() && policy.members_size() == 2 && policy.patterns_size() == 1 &&
            policy.patterns(0).thresholds_size() == 1 && policy.patterns(0).thresholds(0).required() == 2,
            "Expected a 2-of-2 policy");
    for (int slot = 0; slot < 2; ++slot) {
        const auto member = read_transaction<kal_txn::WalletRegistration>(files / ("member-" + std::to_string(slot) + ".pb"));
        require(member.has_falcon() && member.base().public_key().wallet_address() == policy.members(slot).wallet_address(),
                "Falcon member registration does not match its policy slot");
        kal_validator::Block member_block;
        *member_block.mutable_transactions()->add_wallet_registrations() = member;
        member_block.mutable_block_header()->set_version(200044);
        *member_block.mutable_block_header()->mutable_timestamp() = member.base().timestamp();
        verify_at(member_block);
        register_wallet(member);
    }
    require(registered_wallet::owner_message(registration) == read_bytes(files / "policy-preimage.bin"),
            "Native policy signing bytes differ from the SDK preimage");
    kal_validator::Block policy_block;
    *policy_block.mutable_transactions()->add_wallet_registrations() = registration;
    check_deadline(policy_block, registration.base());
    register_wallet(registration);

    const auto coin = read_transaction<kal_txn::CoinTXN>(files / "coin.pb");
    const auto address = registration.base().public_key().wallet_address();
    require(coin.base().public_key().wallet_address() == address && coin.auth().public_key_size() == 1 &&
            coin.auth().public_key(0).wallet_address() == address && coin.auth().public_key(0).witnesses_size() == 2 &&
            coin.auth().signature_size() == 1 && coin.auth().signature(0).empty() &&
            coin.auth().nonce_size() == 1 && coin.auth().nonce(0) == 2 && coin.contract_id() == NETWORK_CONTRACT &&
            coin.input_transfers_size() == 1 && coin.input_transfers(0).amount() == "7" &&
            coin.output_transfers_size() == 1 && coin.output_transfers(0).amount() == "7" &&
            coin.output_transfers(0).wallet_address() == policy.members(0).wallet_address(),
            "Expected seven native parts from the registered policy paid to its first member");
    auto unsigned_coin = coin;
    unsigned_coin.mutable_base()->clear_hash();
    unsigned_coin.mutable_auth()->clear_signature();
    unsigned_coin.mutable_auth()->mutable_public_key(0)->clear_witnesses();
    require(unsigned_coin.SerializeAsString() == read_bytes(files / "coin-preimage.bin"),
            "Native Coin signing bytes differ from the SDK preimage");
    kal_validator::Block coin_block;
    *coin_block.mutable_transactions()->add_coin_txns() = coin;
    check_deadline(coin_block, coin.base());
    for (bool remove : {false, true}) {
        auto changed = coin;
        auto* base = changed.mutable_base();
        if (remove) base->clear_expires_at();
        else base->mutable_expires_at()->set_nanos(coin.base().expires_at().nanos() + 1);
        base->clear_hash();
        const auto hash = Hashing::sha256_hash(changed.SerializeAsString());
        base->set_hash(hash.data(), hash.size());
        require(!signatures::verify_txns(changed), "Original witnesses authorized a changed or removed deadline after rehashing");
    }
    std::cout << "Verified JS Falcon registrations, policy and Coin preimages, witnesses, hashes, and v47 deadline boundaries.\n";
}
}

int main(int argc, char** argv) {
    return disposable_main(argc, argv, verify);
}
