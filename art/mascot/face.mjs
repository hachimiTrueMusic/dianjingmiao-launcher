// The limbal ring, pupil and refracted light share a single painted disc.
// Specular highlights sit on a second surface, closer to the eyelid.
function iris(T) {
  const c=document.createElement('canvas');
  c.width=c.height=512;
  const ctx=c.getContext('2d');
  ctx.translate(256,256);ctx.scale(8,-8);
  function gradient(...stops){
    const g=ctx.createLinearGradient(0,32,0,-32);
    for(const [t,color] of stops)g.addColorStop(t,color);
    return g;
  }
  function oval(x,y,w,h,fill,angle=0){
    ctx.fillStyle=fill;ctx.beginPath();ctx.ellipse(x,y,w,h,angle,0,Math.PI*2);ctx.fill();
  }
  const paint=(curve,fill)=>{ctx.fillStyle=fill;ctx.fill(new Path2D(curve))};
  ctx.fillStyle=gradient([0,'#190f29'],[.53,'#232654'],[1,'#318dc0']);
  ctx.fillRect(-32,-32,64,64);
  oval(0,0,29.6,30.5,gradient([0,'#140f24'],[.24,'#292054'],[.52,'#3855b6'],
    [.73,'#42bef3'],[1,'#a2f6ff']));
  paint('M-29 4 Q-14 19 0 13 Q18 16 29 3 Q27 30 0 30 Q-25 30 -29 4','#19122f99');
  paint('M-24 10 C-19 22 0 24 11 15 Q2 17 -8 12 Q-17 14 -24 10','#c2608385');
  paint('M-26 -9 Q-18 -4 -11 -5 L-5 -10 Q4 -13 12 -6 Q22 -4 26 -11 Q17 -29 0 -30 Q-18 -28 -26 -9','#84ecff85');
  oval(0,-20,16.8,10.4,gradient([.65,'#69e6ff'],[.96,'#d8ffff']));
  for(const s of [-1,1]){
    for(let i=0;i<5;i++)oval(s*(17+i*1.75),-16+i*2,.48,1.6+i*.32,'#cfedff82',-s*.46);
  }
  oval(0,-.6,9.5,12.8,'#6866c055');
  oval(0,-.5,8.1,11.4,gradient([.28,'#0c0b22'],[.53,'#121838'],[.7,'#313b7a']));
  oval(-13,13,6.7,6,'#ff8aa66b');
  oval(17,7,6.3,5.7,'#8fc7ff50');
  paint('M-26 -8 L-21 -3 L-17 -4 L-21 -10Z','#dbfdff');
  oval(10,-21,2.1,1.1,'#f0ffff',.5);
  const map=new T.CanvasTexture(c);
  map.name='Sky glass';
  map.colorSpace=T.SRGBColorSpace;
  return new T.MeshBasicMaterial({map,side:T.DoubleSide});
}

export function sculpt(T,head,{grid,group,interpolate,cheeks}) {
  const {sin,cos,PI,exp,abs,min,max,pow}=Math;
  const bell=x=>exp(-x*x);
  // y, half width, facial plane, occiput. The chin comes forward as the
  // underside of the jaw leaves the neck. A separate nose bridge breaks the profile.
  const sections=[
    [.30,.001,-.019,-.022],[.274,.098,.076,-.139],[.205,.158,.147,-.219],
    [.134,.185,.186,-.235],[.084,.186,.189,-.218],[.044,.18,.18,-.201],
    [.012,.174,.17,-.18],[-.02,.164,.166,-.159],[-.048,.158,.171,-.139],
    [-.068,.152,.176,-.119],[-.088,.145,.177,-.093],[-.11,.134,.174,-.069],
    [-.13,.12,.175,-.042],[-.145,.109,.168,-.013],[-.163,.088,.158,.018],
    [-.184,.06,.148,.057],[-.201,.03,.142,.093],[-.211,.012,.136,.121],
    [-.213,.001,.131,.13]
  ];
  const slice=y=>{
    const i=sections.findIndex(row=>row[0]<=y);
    if(i<=0)return sections[i<0?sections.length-1:0];
    let a=(i-1)/(sections.length-1),b=i/(sections.length-1);
    for(let j=0;j<13;j++){
      const t=(a+b)/2;
      if(interpolate(sections,t)[0]>y)a=t;else b=t;
    }
    return interpolate(sections,(a+b)/2);
  };
  // Independent cornea, slightly yawed outward. The orbital floor stays
  // behind it. The surrounding face blends out toward the nose and cheek.
  const cornea=(x,y)=>{
    const dx=abs(x)-.088;
    return .127-.18*dx-2.55*dx*dx-2.1*(y+.02)**2;
  };
  const smooth=T.MathUtils.smoothstep;
  function depth(x,y,[,w,tip,back]=slice(y)){
    const u=min(1,abs(x)/w),d=(tip-back)*.5;
    const bridge=.015*bell((y+.049)/.049)+.021*bell((y+.071)/.014);
    const cheek=tip-d*(1-pow(1-u*u,.38)) + (1-u**4)*(
        bridge*bell(x/.021) + .005*bell((y+.123)/.014)*bell(x/.044)
        -.014*bell((abs(x)-.064)/.05)*bell((y+.026)/.071)
        +.007*bell((abs(x)-.109)/.048)*bell((y+.079)/.034));
    const dx=abs(x)-.087;
    const radius=Math.hypot(dx/.056,(y+.027)/.036);
    const opening=1-smooth(radius,.84,1.49);
    const orbit=cornea(x,y)-.003;
    return cheek+opening*(orbit-cheek);
  }
  const face=grid(head,'Face',cheeks,176,126,(u,t)=>{
    const row=interpolate(sections,t);
    const [y,w,tip,back]=row,angle=2*PI*(u-.5),x=w*sin(angle);
    return [x,y,cos(angle)>=0?depth(x,y,row):(tip+back)/2+(tip-back)*cos(angle)/2];
  },(u,t,[x,y,z])=>{
    const skin=new T.Color('#ffebdf');
    if(z>0){
      skin.lerp(new T.Color('#ff91a1'),.49*bell((abs(x)-.111)/.046)*bell((y+.079)/.024));
      skin.lerp(new T.Color('#ef997d'),.34*bell((abs(x)-.089)/.054)*bell((y-.016)/.018));
      skin.lerp(new T.Color('#ffb096'),.52*bell(x/.014)*bell((y+.075)/.01));
      skin.lerp(new T.Color('#ff9789'),.37*bell(x/.029)*bell((y+.144)/.009));
    }
    return skin.lerp(new T.Color('#f59c73'),min(.65,max(0,(y-.04)*6)));
  });
  // Keep the socket geometry for occlusion, but paint the normals across
  // its edge as a continuous cheek plane to avoid a hard crescent shadow.
  const {position,normal}=face.geometry.attributes;
  const n=new T.Vector3(),plane=new T.Vector3();
  for(let i=0;i<position.count;i++){
    const x=position.getX(i),y=position.getY(i);
    if(position.getZ(i)<.05)continue;
    const mix=(1-smooth(abs(y+.024),.043,.089))*(1-smooth(abs(x),.137,.167));
    plane.set(x*3.5,y,1).normalize();
    n.fromBufferAttribute(normal,i).lerp(plane,mix*.94*smooth(abs(x),.005,.038)).normalize();
    normal.setXYZ(i,n.x,n.y,n.z);
  }
  const ink=color=>new T.MeshBasicMaterial({color,side:T.DoubleSide});
  const eyes=group(head,'Eyes'),liner=ink('#321b28'),light=ink('#b76c59');
  const glass=iris(T),spark=ink('#fffefa');
  const white=new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide});
  function surface(parent,name,mat,n,k,fn,key){
    const o=grid(parent,name,mat,n,k,(u,v)=>fn(u,v,0));
    if(key){
      const data=[];
      for(let j=0;j<=k;j++)for(let i=0;i<=n;i++)data.push(...fn(i/n,j/k,1));
      const target=new T.Float32BufferAttribute(data,3);
      target.name=key;
      o.geometry.morphAttributes.position=[target];
      o.updateMorphTargets();
    }
    return o;
  }
  for(const s of [-1,1]){
    const side=s===1?'R':'L';
    const pos=(x,y,z)=>[s*x,y,depth(x,y)+z];
    // Profiles are drawn in a 100-unit eye study, from the tear duct out.
    // Independent lid, lash and crease contours meet at the wing.
    const profile=values=>u=>interpolate(values,Math.min(1,u));
    const top=profile([[0,9],[10,20],[22,28],[37,32],[53,31],[68,24],[80,14],[88,3],[87,-8]]);
    const bottom=profile([[0,9],[3,-5],[8,-17],[17,-26],[30,-32],[46,-35],[63,-32],[78,-23],[87,-8]]);
    const shut=profile([[0,-3],[14,-11],[40,-17],[67,-16],[87,-8]]);
    const point=([x,y])=>[.041+.00108*x,-.026+.00091*y];
    function lid(u,v,b){
      const a=top(u),d=bottom(u),c=shut(u);
      return point(a.map((n,i)=>(1-b)*(n*(1-v)+d[i]*v)+b*c[i]));
    }
    // Keep the whites anchored to the opening, including their lash shadow.
    grid(eyes,'Sclera'+side,white,36,14,(u,v)=>{
      const [x,y]=lid(u,v,0);
      return [s*x,y,cornea(x,y)];
    },(u,v)=>new T.Color('#fffcff').lerp(new T.Color('#aa8299'),
      .76*(1-smooth(v,0,.32))+.16*abs(2*u-1)**4));

    // Parameterise an ellipse without poles. Look moves every point of the
    // disc equally in X and follows the curved socket in Z. Orient both
    // textures in camera order so the light always comes from the same side.
    function lens(name,mat,n,dx,dy,rx,ry,lift,travel){
      const part=surface(eyes,name+side,mat,n,n,(u,v,b)=>{
        const a=2*u-1,d=1-2*v;
        const x=s*.084+dx+rx*a*Math.sqrt(1-.5*d*d)+travel*b;
        const y=-.022+dy+ry*d*Math.sqrt(1-.5*a*a);
        // Tuck the far rim beneath the brow even at maximum gaze.
        const tuck=.016*smooth(y,.003,.013);
        return [x,y,cornea(x,y)+lift-tuck];
      },'Look');
      if(mat.map){
        const {uv}=part.geometry.attributes;
        for(let i=0;i<uv.count;i++){
          const a=2*uv.getX(i)-1,d=2*uv.getY(i)-1;
          uv.setXY(i,.5+.5*a*Math.sqrt(1-.5*d*d),.5+.5*d*Math.sqrt(1-.5*a*a));
        }
      }
    }
    lens('Iris',glass,24,0,0,.0306,.0353,.00115,.009);
    lens('Glint',spark,8,.0162,.0078,.0049,.0057,.00225,.005);
    lens('Pinlight',spark,6,-.0126,.014,.0036,.0038,.00225,.005);
    // Eyelids close over the fixed iris. Their inner edges meet at the
    // same crease and the outer edges return into the sculpted socket.
    for(const half of [0,1]){
      const lidSkin=cheeks.clone();
      lidSkin.side=T.DoubleSide;
      const cover=surface(eyes,(half?'LowerLid':'UpperLid')+side,lidSkin,36,9,(u,v,b)=>{
        const [x0,y0]=lid(u,half,b),[x1,y1]=lid(u,half,0);
        const x=x0+(x1-x0+.009*(2*u-1))*v;
        const y=y0+(y1-y0+(half?-.011:.019)*sin(PI*u))*v;
        const z=cornea(x,y)+.0036+.004*v;
        return [s*x,y,z+(depth(x,y)-z)*v**3+.00035];
      },'Blink');
      const colors=[],g=cover.geometry;
      for(let i=0;i<g.attributes.position.count;i++){
        const x=g.attributes.position.getX(i),y=g.attributes.position.getY(i);
        const blush=.49*bell((abs(x)-.111)/.046)*bell((y+.079)/.024);
        const color=new T.Color('#ffebdf').lerp(new T.Color('#ff91a1'),blush)
          .lerp(new T.Color('#ef997d'),.34*bell((abs(x)-.089)/.054)*bell((y-.016)/.018));
        colors.push(...color.toArray());
        plane.set(x*3.5,y,1).normalize().multiplyScalar(half?s:-s);
        g.attributes.normal.setXYZ(i,plane.x,plane.y,plane.z);
      }
      cover.geometry.setAttribute('color',new T.Float32BufferAttribute(colors,3));
    }
    const rim=(x,y,lift)=>[s*x,y,max(depth(x,y)+.001,cornea(x,y)+lift)];
    const line=(name,material,width,fn,key='Blink')=>surface(eyes,name+side,material,36,2,(u,v,b)=>{
      const [x,y]=fn(u,b);
      const edge=name==='Waterline'||name==='Corner'||name==='Crease';
      return (edge?rim:pos)(x,y+(v-.5)*width*sin(PI*u)**.6,edge?.009:.002);
    },key);
    const brush=(name,material,outside,inside,rest,thickness)=>{
      const a=profile(outside),d=profile(inside);
      surface(eyes,name+side,material,48,4,(u,v,b)=>{
        const from=a(u),to=d(u),end=rest(u);
        const [x,y]=point(from.map((n,i)=>(1-b)*(n*(1-v)+v*to[i])+b*end[i]));
        return rim(x,y+b*(.54-v)*thickness*sin(PI*u)**.6,.013-.002*b);
      },'Blink');
    };
    brush('Lash',liner,
      [[-8,7],[7,24],[21,35],[37,41],[55,40],[72,34],[84,26],[95,15],[109,9]],
      [[-8,7],[9,19],[22,27],[37,31],[53,30],[68,23],[80,13],[88,1],[109,9]],
      profile([[-4,-2],[17,-12],[43,-17],[72,-15],[99,-2]]),.007);
    brush('Wing',liner,[[81,18],[91,15],[100,11],[109,9]],
      [[81,18],[86,1],[79,-21],[96,3],[109,9]],profile([[65,-15],[87,-10],[99,-2]]),.005);
    for(const [i,stroke] of [
      [[37,38],[42,40],[46,44]],[[53,37],[60,40],[69,42]],
      [[68,32],[76,33],[84,35]],[[78,25],[87,24],[96,22]]
    ].entries()){
      const curve=profile(stroke);
      surface(eyes,'Flick'+i+side,liner,9,2,(u,v,b)=>{
        const [x,y]=curve(u);
        return rim(...point([x,(y-v*6*(1-u))*(1-b)+b*(-16+u*4)]),.013-.002*b);
      },'Blink');
    }
    line('Waterline',ink('#bd705e'),.0011,(u,b)=>lid(.29+.49*u,1,b));
    line('Corner',ink('#a75b4d'),.0016,(u,b)=>lid(.78+.055*u,1,b));
    const fold=profile([[-4,32],[8,42],[20,47],[33,49],[48,47],[58,44]]);
    line('Crease',ink('#ac6047'),.0017,(u,b)=>{
      const [x,y]=fold(u);return point([x,y-24*b]);
    });
    const brow=profile([[-7,77],[11,86],[36,89],[60,85],[85,76]]);
    line('Brow',ink('#aa643d'),.0049,(u,b)=>{
      const [x,y]=brow(u);return point([x,y+b*4]);
    },'Lift');
    for(let j=0;j<3;j++)line('Flush'+j,ink('#f8a199'),.001,(u)=>[.104+j*.008+u*.004,-.079+.008*u],null);
  }
  surface(head,'Smile',ink('#923e39'),44,3,(u,v,b)=>{
    const x=(2*u-1)*(.028+.004*b);
    const y=-.14+(.005+.004*b)*(2*u-1)**2-.0002*cos(2*PI*u)+(.5-v)*(.00165+.00055*b);
    return [x,y,depth(x,y)+.001];
  },'Smile');
  surface(head,'Nose',light,16,2,(u,v)=>{
    const x=-.004+.006*u,y=-.078-.002*sin(PI*u)+.0013*v;
    return [x,y,depth(x,y)+.001];
  });
}
