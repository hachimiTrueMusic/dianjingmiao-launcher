// Pose in local joint space. Keep motion deterministic, including the lead
// of the gaze and the delayed response of the ear tips, hair and fabric.
const {sin,cos,PI,exp}=Math;
const pulse=(d,width)=>exp(-((d/width)**2));
export function pose(time,pointerX=0,pointerY=0,bias=0){
  const t=time%8,phase=t*PI/4;
  const breath=sin(2*phase),sway=sin(phase);
  const blinkAt=start=>pulse(t-start,t<start?.059:.094);
  const blink=blinkAt(2.42)+blinkAt(6.34);
  const notice=pulse(t-4.7,.79);
  const yaw=bias+.125*pointerX+.086*sway-.052*notice;
  const pitch=-.04-.08*pointerY+.018*breath+.048*notice;
  const nod=.035*sway-.039*notice;
  const rotations={
    Spine:[.011*breath,.018*sway,.009*sway],
    Chest:[-.019*breath,.036*pointerX+.013*sway,-.009*sin(phase-.42)],
    Neck:[pitch*.34,yaw*.33,nod*.25],
    Head:[pitch*.66,yaw*.67,nod*.75],
    HairBase:[-pitch*.72+.014*sin(2*phase-.43),-yaw*.58,-nod*.72],
    HairEnds:[.027*sin(2*phase-.83),.049*sin(phase-.55),.038*sin(phase-.65)],
    Skirt:[.006*breath,.029*sin(phase-.64),.011*sin(phase-.59)],
    CatTail:[.048*breath,.36*sin(phase+.75),.076*cos(phase)]
  };
  for(const side of ['L','R']){
    const s=side==='L'?-1:1;
    const flick=pulse(t-4.23-s*.086,.12)-.48*pulse(t-4.39-s*.086,.13);
    rotations['Ear'+side]=[.05*flick,0,-s*(.38+.115*flick)];
    rotations['TailHair'+side]=[.027*sin(2*phase+s*.45),.024*sway,-nod*.65+.044*sin(2*phase-.4+s*.28)+pointerX*.035];
    rotations['Shoulder'+side]=[0,0,s*.016*breath];
    rotations['UpperArm'+side]=[s*.043+.025*sin(phase+s),0,s*(.018+.022*sin(2*phase-.5))];
    rotations['Forearm'+side]=[-.105+s*.06+.037*cos(phase+s),-.08*s,-s*.018];
    rotations['Palm'+side]=[.05*cos(phase+.35),s*.08,s*.051*sin(2*phase-.9)];
  }
  const smile=.34+.49*notice+.12*sway;
  return {rotations,expressions:{
    Blink:blink, Lift:.28+.44*notice+.12*breath, Smile:smile,
    Look:(1-blink)*(.55*pointerX+.26*sin(phase+.26)-.34*pulse(t-4.45,.59)-bias)
  }};
}

export function controller(root){
  const joints={},shapes=[];
  root.traverse(node=>{
    if(node.isBone||node.isGroup)joints[node.name]=node;
    if(node.morphTargetDictionary)shapes.push([node,Object.keys(node.morphTargetDictionary)]);
  });
  return (t,x,y,bias)=>{
    const {rotations,expressions}=pose(t,x,y,bias);
    for(const name in rotations)joints[name].rotation.set(...rotations[name]);
    for(const [mesh,keys] of shapes){
      keys.forEach((key,i)=>mesh.morphTargetInfluences[i]=expressions[key]);
    }
  };
}
