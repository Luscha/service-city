import CopyWebpackPlugin from 'copy-webpack-plugin';
import fs from 'fs';
import path from 'path';
import webpack, { type Configuration } from 'webpack';
import { merge } from 'webpack-merge';
import grafanaConfig, { type Env } from './.config/webpack/webpack.config.ts';

const HERE = process.cwd();
const CORE = path.resolve(HERE, '../src');
const ASSETS = path.resolve(HERE, '../assets');
const manifest: { files: string[]; packs: string[] } = JSON.parse(
  fs.readFileSync(path.join(HERE, 'assets-manifest.json'), 'utf8')
);

/** Where each shipped asset pack comes from (all CC0 1.0). */
const PACK_SOURCES: Record<string, string> = {
  'kenney-city-kit-commercial': 'https://kenney.nl/assets/city-kit-commercial',
  'kenney-city-kit-suburban': 'https://kenney.nl/assets/city-kit-suburban',
  'kenney-city-kit-industrial': 'https://kenney.nl/assets/city-kit-industrial',
  'kenney-city-kit-roads': 'https://kenney.nl/assets/city-kit-roads',
  'kenney-nature-kit': 'https://kenney.nl/assets/nature-kit',
  'kenney-car-kit': 'https://kenney.nl/assets/car-kit',
  'kenney-mini-characters': 'https://kenney.nl/assets/mini-characters',
  'kenney-particle-pack': 'https://kenney.nl/assets/particle-pack',
  'kaykit-city-builder-bits': 'https://github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0',
};

function assetCredits(): string {
  const lines = [
    'Service City ships 3D models and sprites from the following packs, all released under',
    'Creative Commons Zero (CC0 1.0, public domain). Credit is not required; it is given anyway.',
    '',
  ];
  for (const p of manifest.packs)
    lines.push(`${p}\n  source: ${PACK_SOURCES[p] ?? 'unknown'}\n  license: CC0 1.0 (see city/${p}/LICENSE.txt)\n`);
  return lines.join('\n');
}

/**
 * Writes THIRD_PARTY_LICENSES from the npm packages that actually end up in the bundle (Grafana's
 * own runtime packages are externals and are not shipped).
 */
class ThirdPartyLicenses {
  apply(compiler: webpack.Compiler) {
    compiler.hooks.thisCompilation.tap('ThirdPartyLicenses', (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: 'ThirdPartyLicenses', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL },
        () => {
          const pkgs = new Map<string, string>();
          for (const m of compilation.modules) {
            const res = (m as webpack.NormalModule).resource;
            const hit = res && /^(.*node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(res);
            if (hit) pkgs.set(hit[1], hit[1]);
          }
          const parts: string[] = ['Third-party software bundled in this plugin.', ''];
          for (const dir of [...pkgs.keys()].sort()) {
            const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
            const lic = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
            parts.push(
              '='.repeat(78),
              `${pj.name}@${pj.version}  (${pj.license ?? 'see below'})`,
              pj.homepage ?? pj.repository?.url ?? '',
              ''
            );
            parts.push(lic ? fs.readFileSync(path.join(dir, lic), 'utf8').trim() : `License: ${pj.license}`, '');
          }
          compilation.emitAsset('THIRD_PARTY_LICENSES', new webpack.sources.RawSource(parts.join('\n')));
          compilation.emitAsset('ASSETS_CREDITS', new webpack.sources.RawSource(assetCredits()));
        }
      );
    });
  }
}

const config = async (env: Env): Promise<Configuration> => {
  const base = await grafanaConfig(env);
  // The scaffold copies every src/**/*.json (fixtures too) and expects LICENSE next to package.json.
  base.plugins = (base.plugins ?? []).filter((p) => !(p instanceof CopyWebpackPlugin));
  // Bundled licenses go to THIRD_PARTY_LICENSES; no extracted-comments LICENSE.txt next to them.
  for (const m of base.optimization?.minimizer ?? []) {
    const opts = (m as { options?: { extractComments?: unknown } }).options;
    if (opts && 'extractComments' in opts) opts.extractComments = false;
  }
  return merge(base, {
    resolve: {
      alias: {
        '@city': CORE,
        // One three.js for the plugin and the shared core in ../src.
        three: path.resolve(HERE, 'node_modules/three'),
        'three-bvh-csg': path.resolve(HERE, 'node_modules/three-bvh-csg'),
        'three-mesh-bvh': path.resolve(HERE, 'node_modules/three-mesh-bvh'),
      },
    },
    plugins: [
      new CopyWebpackPlugin({
        patterns: [
          // Catalog README, changelog and licence live outside src/ (README next to package.json).
          { from: '../README.md', to: '.' },
          { from: 'plugin.json', to: '.' },
          { from: '../../CHANGELOG.md', to: '.', force: true },
          { from: '../../LICENSE', to: '.' },
          { from: 'img', to: 'img' },
          ...manifest.files.map((f) => ({ from: path.join(ASSETS, f), to: `city/${f}` })),
          ...manifest.packs.map((p) => ({ from: path.join(ASSETS, p, 'LICENSE.txt'), to: `city/${p}/LICENSE.txt` })),
          // Still-mode sprites baked from the models (npm run sprites in the repo root).
          { from: path.join(ASSETS, 'sprites'), to: 'city/sprites' },
        ],
      }),
      new ThirdPartyLicenses(),
    ],
    performance: { hints: false },
  });
};

export default config;
