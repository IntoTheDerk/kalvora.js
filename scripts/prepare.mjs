import { execSync } from 'node:child_process';

// Some npm versions run prepare while inspecting a pack, even with --ignore-scripts.
// A nested npm ci inherits --dry-run and can remove the existing proto toolchain.
if (process.env.npm_config_dry_run !== 'true' && process.env.npm_config_ignore_scripts !== 'true') {
  execSync('npm ci --prefix proto --include=dev --no-audit --no-fund && npm run build', { stdio: 'inherit' });
}
