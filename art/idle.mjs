import * as T from 'three';
import {pose} from './mascot/pose.mjs';

// Bake the same curves the launcher samples. Add dense keys around eyelid closure.
export function idleClip(root) {
  const times=Array.from({length:97},(_,i)=>i/12);
  const tracks=[];
  const samples=times.map(t=>pose(t));
  for(const name of Object.keys(samples[0].rotations)){
    const keys=samples.flatMap(frame=>new T.Quaternion().setFromEuler(
      new T.Euler(...frame.rotations[name])).toArray());
    tracks.push(new T.QuaternionKeyframeTrack(name+'.quaternion',times,keys));
  }
  const frames=times.concat(...[2.42,6.34].map(center=>
    Array.from({length:21},(_,i)=>center+(i-9)/60))).sort((a,b)=>a-b);
  const faces=frames.map(t=>pose(t).expressions);
  root.traverse(node=>{
    if(!node.morphTargetDictionary)return;
    const keys=Object.keys(node.morphTargetDictionary);
    tracks.push(new T.NumberKeyframeTrack(node.name+'.morphTargetInfluences',frames,
      faces.flatMap(frame=>keys.map(k=>frame[k]))));
  });
  return new T.AnimationClip('Idle',8,tracks);
}
