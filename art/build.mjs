import {build} from 'esbuild';

// Commit the offline bundle: normal Tauri builds need no additional JS build step.
await build({ entryPoints:['live.mjs'], bundle:true, minify:true, format:'iife',
  target:'chrome109', outfile:'../ui/studio.js',
  banner:{js:'/* Generated from art/live.mjs. Three.js license in assets/three-LICENSE.txt */'} });
