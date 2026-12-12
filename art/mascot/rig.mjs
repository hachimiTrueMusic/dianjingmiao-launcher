import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// Build a single bind-space surface with material groups. The small rigid
// accessories and the facial morphs stay on their parent joints.
export function bindCharacter(T,root,hairOffset=0) {
  const parts=[],joints=[],offsets=new Map();
  function joint(parent,name,x,y,z=0){
    const bone=new T.Bone();
    bone.name=name;
    const p=new T.Vector3(x,y,z);
    offsets.set(bone,p);
    parent.add(bone);
    bone.position.copy(p);
    if(offsets.has(parent))bone.position.sub(offsets.get(parent));
    joints.push(bone);
    return bone;
  }
  const hips=joint(root,'Hips',0,1.075);
  const spine=joint(hips,'Spine',0,1.169);
  const chest=joint(spine,'Chest',0,1.339);
  const neck=joint(chest,'Neck',0,1.553);
  const head=joint(neck,'Head',0,1.641,.008);
  const hair=joint(head,'HairBase',0,1.642+hairOffset,-.092);
  const tips=joint(hair,'HairEnds',0,1.376+hairOffset,-.14);
  const skirt=joint(hips,'Skirt',0,1.148);
  const find=name=>root.getObjectByName(name);
  const body=find('Body'),crown=find('Skull'),locks=find('BackHair');
  const sides={};
  root.updateMatrixWorld(true);
  const oldHead=crown.parent;
  head.attach(crown);
  oldHead.removeFromParent();
  hips.attach(find('CatTail'));
  for(const sign of [-1,1]){
    const side=sign>0?'R':'L';
    const shoulder=joint(chest,'Shoulder'+side,sign*.047,1.518);
    const upper=joint(shoulder,'UpperArm'+side,sign*.132,1.501);
    const lower=joint(upper,'Forearm'+side,sign*.162,1.273,-.016);
    const palm=joint(lower,'Palm'+side,sign*.258,1.019,.041);
    const hip=joint(hips,'Thigh'+side,sign*.081,1.06);
    const calf=joint(hip,'Shin'+side,sign*.074,.576,.009);
    const foot=joint(calf,'Foot'+side,sign*.082,.11,-.009);
    lower.attach(find('Wrist'+side));
    palm.attach(find('Hand'+side));
    foot.attach(find('Loafer'+side));
    sides[side]={shoulder,upper,lower,hip,calf,foot};
  }
  root.updateMatrixWorld(true);
  const smooth=(y,a,b)=>T.MathUtils.smoothstep(y,a,b);
  function skin(o,weights){
    const g=o.geometry.clone().applyMatrix4(o.matrixWorld);
    const p=g.attributes.position,ids=[],influence=[];
    if(!g.attributes.color)g.setAttribute('color',new T.Float32BufferAttribute(new Float32Array(3*p.count).fill(1),3));
    for(let i=0;i<p.count;i++){
      const [a,b=a,t=0]=weights(p.getY(i),p.getX(i)>0?sides.R:sides.L);
      ids.push(t===1?0:joints.indexOf(a),t===0?0:joints.indexOf(b),0,0);
      influence.push(1-t,t,0,0);
    }
    g.setAttribute('skinIndex',new T.Uint16BufferAttribute(ids,4));
    g.setAttribute('skinWeight',new T.Float32BufferAttribute(influence,4));
    parts.push([g,o.material]);
  }
  body.traverse(o=>{
    if(!o.isMesh)return;
    skin(o,(y,side)=>{
      if(o.name==='Silk')return y>1.44?[side.upper,side.shoulder,smooth(y,1.44,1.547)]:
        [side.lower,side.upper,smooth(y,1.218,1.323)];
      if(o.name==='Neck')return y>1.59?[neck,head,smooth(y,1.59,1.66)]:[chest,neck,smooth(y,1.53,1.59)];
      if(/^(Leg|Stocking)/.test(o.name))return y<.2?[side.foot,side.calf,smooth(y,.09,.18)]:
        [side.calf,side.hip,smooth(y,.51,.65)];
      if(['Pleats','Lining'].includes(o.name))return [skirt,hips,smooth(y,.99,1.155)];
      return y<1.244?[hips,spine,smooth(y,1.15,1.244)]:[spine,chest,smooth(y,1.244,1.392)];
    });
  });
  locks.traverse(o=>{
    if(o.isMesh)skin(o,y=>{
      const rest=y-hairOffset;
      return rest<1.493?[tips,hair,smooth(rest,1.23,1.493)]:[hair,head,smooth(rest,1.493,1.723)];
    });
  });
  body.removeFromParent();
  locks.removeFromParent();
  const materials=[...new Set(parts.map(([,m])=>m))];
  const groups=materials.map(m=>mergeGeometries(parts.filter(([,mat])=>m===mat).map(([g])=>g)));
  const geometry=mergeGeometries(groups,true);
  const skinMesh=new T.SkinnedMesh(geometry,materials);
  skinMesh.name='Body';
  skinMesh.frustumCulled=false;
  root.add(skinMesh);
  skinMesh.bind(new T.Skeleton(joints));
  return root;
}
