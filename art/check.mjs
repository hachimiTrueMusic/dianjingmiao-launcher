import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';

// Exercise the same rig and framing as the live launcher without GPU drawing.
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`
 import * as T from 'three';
 import {stage} from './scene.mjs';
 window.measure=skin=>{
   const view=stage(skin),{model,scene}=view;
   const node=name=>model.getObjectByName(name);
   const placement=model.position.clone(),doll=model.parent;
   model.removeFromParent();
   model.position.set(0,0,0);
   model.updateMatrixWorld(true);
   const box=name=>new T.Box3().setFromObject(node(name),true);
   const chin=box('Face').min.y,top=box('Hair').max.y;
   const wing=node('WingR'),points=wing.geometry.attributes.position;
   const v=new T.Vector3();
   let corner,outer=-Infinity;
   for(let i=0;i<points.count;i++){
     v.fromBufferAttribute(points,i).applyMatrix4(wing.matrixWorld);
     if(v.x>outer){outer=v.x;corner=v.y}
   }
   const ratio=100*(top-corner)/(top-chin);
   for(const s of [-1,1]){
     const hand=node(s>0?'HandR':'HandL');
     const tip=name=>{
       const pos=hand.getObjectByName(name).geometry.attributes.position;
       return v.fromBufferAttribute(pos,pos.count-1).clone();
     };
     const fingers=[0,1,2,3].map(i=>tip('Finger'+i));
     const ordered=[tip('Thumb'),...fingers];
     if(!ordered.every((pt,i)=>!i||s*(ordered[i-1].x-pt.x)>0))
       throw Error('Thumb and finger order');
     if(!fingers.every(f=>f.z>0&&f.y<=fingers[3].y))throw Error('Finger curl');
   }
   // Gaze translates the iris without stretching it. Reflections track
   // part of that displacement and the socket remains stationary.
   for(const side of ['L','R']){
     if(node('Sclera'+side).morphTargetDictionary)throw Error('Sclera must stay fixed');
     const travel=name=>{
       const mesh=node(name+side),g=mesh.geometry;
       const rest=g.attributes.position,target=g.morphAttributes.position[mesh.morphTargetDictionary.Look];
       const dx=target.getX(0)-rest.getX(0);
       for(let i=0;i<rest.count;i++){
         if(Math.abs(target.getX(i)-rest.getX(i)-dx)>1e-7||target.getY(i)!==rest.getY(i))
           throw Error('Distorted gaze: '+mesh.name);
       }
       return dx;
     };
     const dx=travel('Iris');
     for(const glint of ['Glint','Pinlight']){
       const shift=travel(glint);
       if(!(shift>0&&shift<dx))throw Error('Corneal reflection travel');
     }
   }
   // Check the inside of each band cross-section against the actual
   // hair surface. Both live on the same rigid head joint in all poses.
   let clearance=Infinity;
   if(skin==='y2k'){
     const shells=[];
     node('Hair').traverse(o=>{
       if(o.isMesh&&o.name!=='Contour'&&!o.parent.name.startsWith('TailHair'))shells.push(o);
     });
     const ray=new T.Raycaster(),ph=node('Headphones'),band=node('Headband');
     const pos=band.geometry.attributes.position;
     let hits=0;
     for(let i=0;i<pos.count;i++){
       const pt=v.fromBufferAttribute(pos,i).applyMatrix4(band.matrixWorld);
       const local=ph.worldToLocal(pt.clone());
       if(local.y<.105)continue; // cups cover the ends of the rail
       const origin=ph.localToWorld(new T.Vector3(0,0,local.z));
       const radial=pt.clone().sub(origin).normalize();
       ray.set(pt.clone().addScaledVector(radial,.1),radial.negate());
       const hit=ray.intersectObjects(shells,false)[0];
       if(hit){hits++;clearance=Math.min(clearance,hit.distance-.1)}
     }
     if(!hits||clearance<0)throw Error('Headband clearance (mm): '+clearance*1000);
     for(const side of ['L','R']){
       const center=node('Driver'+side).getWorldPosition(new T.Vector3());
       if(Math.abs(center.y-corner)>.01)throw Error('Check ear cup height');
     }
   }
   doll.add(model);
   model.position.copy(placement);
   let gap=Infinity;
   const stub={shadowMap:{},render:()=>scene.updateMatrixWorld(true)};
   for(let i=0;i<=96;i++){
     for(const [x,y] of [[0,0],[1,1],[-1,1],[-1,-1],[1,-1]]){
       view.render(stub,i/12,x,y);
       const height=Math.max(box('EarR').max.y,box('EarL').max.y,skin==='y2k'?box('Halo').max.y:0);
       gap=Math.min(gap,360-height-(skin==='aero'?64:54));
     }
   }
   view.dispose();
   return {skin,top,corner,chin,ratio,gap,bandGapMM:skin==='y2k'?clearance*1000:null};
 };`},bundle:true,write:false});
const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'msedge',headless:true});
try{
 const page=await browser.newPage();
 await page.addScriptTag({content:outputFiles[0].text});
 const results=await page.evaluate(()=>['aero','y2k'].map(window.measure));
 console.table(results);
 for(const {ratio,gap} of results){
   assert.equal(ratio.toFixed(1),'64.3');
   assert.ok(gap>8,'Keep ear tips clear of the toolbar');
 }
}finally{await browser.close()}
