import * as T from 'three';
import {pop,coast,printLayer} from './print.mjs';
import {bubbles} from './foam.mjs';
import {popProps} from './props.mjs';
import {createMascot} from './mascot/mascot.mjs';
import {controller} from './mascot/pose.mjs';
import {finish} from './finish.mjs';

export function lightRig(root,skin) {
  const add=(hex,strength,x,y,z)=>{
    const key=new T.DirectionalLight(hex,strength);
    key.position.set(x,y,z);
    root.add(key);
    return key;
  };
  root.add(new T.HemisphereLight(0xfff9ff,0xffede5,1.76));
  const main=add(0xfff1ed,1.75,-4,7,8);
  add(0xd1eeff,.66,5,1,4);
  add(skin==='y2k'?0xff85c4:0x87faff,2.75,3,3,-4);
  return main;
}

export function stage(skin) {
  const city = skin==='y2k';
  const scene=new T.Scene();
  const camera=new T.OrthographicCamera(-640,640,360,-360,1,3600);
  camera.position.z=1600;
  const paper = new T.CanvasTexture(printLayer(city?pop:coast));
  paper.colorSpace=T.SRGBColorSpace;
  scene.background=paper;
  const main=lightRig(scene,skin);
  main.position.set(-340,700,1040);
  main.castShadow=true;
  main.shadow.mapSize.set(1024,1024);
  Object.assign(main.shadow.camera,{left:-550,right:550,top:550,bottom:-550,near:100,far:2200});
  main.shadow.camera.updateProjectionMatrix();
  main.shadow.normalBias=1.7;
  main.shadow.radius=3;
  main.target.position.set(260,0,0);
  scene.add(main.target);
  const effects=new T.Group();
  scene.add(effects);
  const decorate=city?popProps(effects):bubbles(effects,paper);
  const uniforms=new Set();
  effects.traverse(m=>{if(m.material?.uniforms)uniforms.add(m.material.uniforms)});
  const model=createMascot(T);
  model.traverse(o=>{
    if(!o.isMesh||o.material.transparent)return;
    o.receiveShadow=true;
    o.castShadow=!o.name.includes('Lid');
  });
  finish(model,city);
  const doll=new T.Group();
  doll.add(model);
  model.position.y=-1.672;
  doll.scale.setScalar(city?1300:1270);
  scene.add(doll);
  const node=name=>model.getObjectByName(name);
  if(node('Headphones'))node('Headphones').visible=city;
  const animate=controller(model);
  const render=(renderer,t=0,x=0,y=0)=>{
    renderer.shadowMap.enabled=true;
    renderer.shadowMap.type=T.PCFShadowMap;
    for(const u of uniforms) {
      u.time.value=t;
      u.cursor.value.set(x,y);
    }
    decorate(t,x,y);
    const v=Math.sin(t*1.7);
    doll.position.set((city?266:283)+x*4, (city?-12:-9)+v*3.2+y*2,0);
    doll.rotation.set(.012,(city?-.36:.21)+x*.055,city?-.10:.09);
    animate(t,x,y,city?.145:-.13);
    renderer.render(scene,camera);
  };
  function dispose() {
    main.shadow.dispose();
    const resources=new Set([paper]);
    scene.traverse(item=>{
      if(item.geometry) resources.add(item.geometry);
      if(item.skeleton)resources.add(item.skeleton);
      if(item.material) for(const mat of [item.material].flat()) {
        resources.add(mat);
        for(const tex of Object.values(mat))if(tex?.isTexture)resources.add(tex);
      }
    });
    resources.forEach(r=>r.dispose());
  }
  return {render,dispose,model,scene,camera};
}
