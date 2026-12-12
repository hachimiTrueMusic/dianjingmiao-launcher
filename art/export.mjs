import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';

const preview=process.argv.includes('--preview');
const dest=resolve(process.env.DJM_OUTPUT||'../../studio3d');
await mkdir(dest,{recursive:true});
const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'msedge',headless:true,args:['--enable-unsafe-swiftshader']});
try {
 const p=await browser.newPage({viewport:{width:1280,height:720}});
 p.on('pageerror',e=>console.error(e));
 p.on('console',m=>{if(m.type()!=='warning')console.log(m.text().slice(0,900))});
 const {outputFiles}=await build({stdin:{contents:`
 import * as T from 'three';
 import {stage} from './scene.mjs';
 import {GLTFExporter} from 'three/examples/jsm/exporters/GLTFExporter.js';
 import {createMascot} from './mascot/mascot.mjs';
 import {idleClip} from './idle.mjs';
 window.bake=(skin,scale)=>{
  const r=new T.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});
  r.setSize(1280*scale,720*scale);
  const set=stage(skin);
  set.render(r);
  console.log(skin,JSON.stringify(r.info.render));
  const result=r.domElement.toDataURL('image/webp',.945).split(',')[1];
  set.dispose();r.dispose();r.forceContextLoss();
  return result;
 };
 window.exportModel=async()=>{
   const model=createMascot(T);
   const idle=idleClip(model);
   // glTF skins should be siblings of the root bone, without a wrapper transform.
   const scene=new T.Scene();
   scene.name='DJM';
   scene.add(...model.children);
   const buffer=await new GLTFExporter().parseAsync(scene,{binary:true,trs:true,animations:[idle]});
   const file=new FileReader();
   file.readAsDataURL(new Blob([buffer]));
   return new Promise(resolve=>file.onload=()=>resolve(file.result.split(',')[1]));
 };`,resolveDir:process.cwd()},bundle:true,write:false});
 await p.addScriptTag({content:outputFiles[0].text});
 for(const skin of ['y2k','aero']){
   const webp=await p.evaluate(([skin,s])=>window.bake(skin,s),[skin,preview?1:1.5]);
   await writeFile(resolve(preview?dest:'../ui/assets',skin+'.webp'),Buffer.from(webp,'base64'));
 }
 if(!preview) {
   const data=await p.evaluate(()=>window.exportModel());
   await writeFile(resolve(dest,'DJM.glb'),Buffer.from(data,'base64'));
 }
} finally {await browser.close()}
