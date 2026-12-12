import {WebGLRenderer} from 'three';
import {stage} from './scene.mjs';

let renderer, view, frame, releaseTimer, current, blocked=false;
let targetX=0, targetY=0, x=0, y=0, elapsed=0, last=0;
const pointer=e=>{
  targetX=e.clientX/innerWidth*2-1;
  targetY=1-e.clientY/innerHeight*2;
};
const center=()=>{targetX=targetY=0};
function pause(){
  cancelAnimationFrame(frame);
  frame=0;
  last=0;
  removeEventListener('pointermove',pointer);
  removeEventListener('blur',center);
}
function release(){
  pause();
  view?.dispose();
  view=null;
  if(renderer){
    const canvas=renderer.domElement;
    canvas.removeEventListener('webglcontextlost',fallback);
    canvas.remove();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer=null;
  }
}
function fallback(error){
  blocked=true;
  console.warn('3D 场景不可用，使用静态画面',error);
  release();
}
function tick(now){
  frame=requestAnimationFrame(tick);
  if(last && now-last<1000/30-1) return;
  const dt=last?Math.min(.10,(now-last)/1000):0;
  last=now;
  elapsed+=dt;
  const speed=1-Math.exp(-6*dt);
  x+=(targetX-x)*speed;
  y+=(targetY-y)*speed;
  try {
    view.render(renderer,elapsed,x,y);
  } catch(error) { fallback(error); }
}
function show(skin,paused){
  if(blocked)return;
  clearTimeout(releaseTimer);
  if(current!==skin){
    release();
    current=skin;
    x=y=elapsed=0;
    center();
  }
  if(!skin || paused){
    pause();
    if(renderer) releaseTimer=setTimeout(release,30000);
    return;
  }
  if(frame)return;
  try {
    if(!renderer){
      const canvas=document.createElement('canvas');
      const context=canvas.getContext('webgl2',{alpha:false,antialias:true,powerPreference:'low-power',failIfMajorPerformanceCaveat:true});
      if(!context){blocked=true;return}
      renderer=new WebGLRenderer({canvas,context,alpha:false,antialias:true});
      renderer.setPixelRatio(Math.min(devicePixelRatio,1.25));
      renderer.setSize(1280,720,false);
      view=stage(skin);
      canvas.className='studio';
      canvas.setAttribute('aria-hidden','true');
      canvas.addEventListener('webglcontextlost',fallback);
      document.querySelector('#backdrop').after(canvas);
    }
    addEventListener('pointermove',pointer);
    addEventListener('blur',center);
    tick(performance.now());
  }catch(error){fallback(error)}
}
window.djmStudio={show};
