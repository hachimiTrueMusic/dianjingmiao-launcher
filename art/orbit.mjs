import * as T from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {finish} from './finish.mjs';
import {lightRig} from './scene.mjs';
const el=id=>document.getElementById(id);
const buffer=Uint8Array.from(atob(el('model').textContent),c=>c.charCodeAt(0)).buffer;
new GLTFLoader().parse(buffer,'',({scene:model,animations})=>{
 const scene=new T.Scene();
 scene.add(model);
 const lamp=lightRig(scene,'y2k');
 lamp.position.set(-2.15,5.3,6.7);
 lamp.target.position.set(0,1.45,0);scene.add(lamp.target);
 lamp.castShadow=true;
 lamp.shadow.mapSize.set(1536,1536);
 Object.assign(lamp.shadow.camera,{left:-.67,right:.67,top:.74,bottom:-1.68,near:4,far:12});
 lamp.shadow.camera.updateProjectionMatrix();lamp.shadow.normalBias=.0015;
 lamp.shadow.bias=-.00006;
 const cam=new T.OrthographicCamera(-1,1,1,-1,.01,30);
 const r=new T.WebGLRenderer({alpha:true,antialias:true});
 r.shadowMap.enabled=true;r.shadowMap.type=T.PCFShadowMap;
 document.body.append(r.domElement);
 const orbit=new OrbitControls(cam,r.domElement);
 orbit.minZoom=.6;orbit.maxZoom=5;
 function reset(){
   cam.position.set(0,1,6);cam.zoom=1;
   orbit.target.set(0,1,0);orbit.update();cam.updateProjectionMatrix();
 }
 function resize(){
   const h=1.14,w=h*innerWidth/innerHeight;
   Object.assign(cam,{left:-w,right:w,top:h,bottom:-h});
   cam.updateProjectionMatrix();r.setPixelRatio(Math.min(devicePixelRatio,2));r.setSize(innerWidth,innerHeight);
 }
 reset();resize();addEventListener('resize',resize);
 const mixer=new T.AnimationMixer(model);
 const idle=mixer.clipAction(animations[0]);
 const parts=[],cache=new Map();
 model.traverse(o=>{
   if(!o.isMesh)return;
   if(!cache.has(o.material))cache.set(o.material,o.material.clone());
   const raw=o.material,ink=cache.get(raw);
   parts.push({o,raw,ink});
   o.material=ink;
   o.receiveShadow=!!ink.isMeshStandardMaterial;
   o.castShadow=o.receiveShadow&&!o.name.includes('Lid');
 });
 const outlines=finish(model);
 el('near').onclick=()=>{reset();cam.zoom=Math.min(4.22,4.6*innerWidth/innerHeight);cam.position.y=orbit.target.y=1.711;cam.updateProjectionMatrix()};
 el('side').onclick=()=>{el('near').click();cam.position.set(6,orbit.target.y,0);orbit.update()};
 el('crown').onclick=()=>{el('near').click();orbit.target.y=1.76;cam.position.set(.6,7.6,1.74);orbit.update()};
 el('hands').onclick=()=>{
   reset();
   cam.zoom=Math.min(5,1.95*innerWidth/innerHeight);
   cam.position.y=orbit.target.y=.964;
   cam.updateProjectionMatrix();
 };
 el('turn').onclick=()=>{cam.position.sub(orbit.target).applyAxisAngle(new T.Vector3(0,1,0),Math.PI).add(orbit.target);orbit.update()};
 el('phones').onclick=()=>model.getObjectByName('Headphones').visible=el('phones').classList.toggle('on');
 model.getObjectByName('Headphones').visible=el('phones').classList.contains('on');
 el('near').click();
 let playing=false;
 function play(value){idle.play();playing=value;el('play').classList.toggle('on',value)}
 el('play').onclick=()=>play(!playing);
 function scrub(time){
   play(false);
   mixer.setTime(time);
 }
 el('time').oninput=()=>scrub(el('time').valueAsNumber);
 el('blink').onclick=()=>{el('near').click();scrub(2.42)};

 el('style').onclick=()=>{
   const on=el('style').classList.toggle('on');
   for(const {o,raw,ink} of parts){
     o.material=on?ink:raw;
     o.receiveShadow=on&&ink.isMeshStandardMaterial;
   }
   for(const o of outlines)o.visible=on;
   lamp.castShadow=on;
 };
 el('reset').onclick=reset;
 let last=0;
 r.setAnimationLoop(now=>{
   if(now-last<32)return;
   if(playing)mixer.update(Math.min(.1,(now-last)/1000));
   const time=playing?mixer.time%8:mixer.time;
   el('time').value=time;
   el('stamp').textContent=time.toFixed(2)+' s';
   last=now;orbit.update();r.render(scene,cam);
 });
},err=>{document.querySelector('footer').textContent=String(err)});
