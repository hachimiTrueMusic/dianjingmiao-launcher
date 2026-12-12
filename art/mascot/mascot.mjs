import {bindCharacter} from './rig.mjs';
import {sculpt} from './face.mjs';
/** Electric Miao. One model unit equals a metre. Front +Z. Ground y=0. */
export function createMascot(T) {
  const {PI,sin,cos,sqrt,max,min,abs,exp} = Math, tau=PI*2;
  const V = (x,y,z) => new T.Vector3(x,y,z);
  const root=new T.Group();
  root.name='DJM';
  const group=(parent,name,x=0,y=0,z=0)=>{
    const o=new T.Group();
    o.name=name; o.position.set(x,y,z); parent.add(o);
    return o;
  };
  const mat=(name,color,roughness=.72,metalness=0,other={})=>{
    const m=new T.MeshStandardMaterial({color,roughness,metalness,...other});
    m.name=name;
    return m;
  };
  const mesh=(p,name,g,m,x=0,y=0,z=0)=>{
    const o=new T.Mesh(g,m);o.name=name;o.position.set(x,y,z);p.add(o);return o;
  };
  const sphere = new T.SphereGeometry(1,24,16);
  function egg(p,name,m,x,y,z,w,h,d) {
    const o=mesh(p,name,sphere,m,x,y,z);
    o.scale.set(w,h,d);
    return o;
  }
  function grid(p,name,m,n,k,fn,colors) {
    const pos=[],uv=[],rgb=[],index=[];
    for(let j=0;j<=k;j++) for(let i=0;i<=n;i++) {
      const a=i/n,t=j/k,v=fn(a,t);
      pos.push(...v);uv.push(a,1-t);
      if(colors)rgb.push(...colors(a,t,v).toArray());
      if(i<n&&j<k){
        const l=j*(n+1)+i;
        index.push(l,l+n+1,l+1,l+1,l+n+1,l+n+2);
      }
    }
    const g=new T.BufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(pos,3));
    g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
    if(colors)g.setAttribute('color',new T.Float32BufferAttribute(rgb,3));
    g.setIndex(index);
    g.computeVertexNormals();
    return mesh(p,name,g,m);
  }
  function wire(p,name,m,pts,r,n=18) {
    return mesh(p,name,new T.TubeGeometry(new T.CatmullRomCurve3(pts.map(a=>V(...a))),n,r,7),m);
  }

  function interpolate(rows,t) {
    const f=t*(rows.length-1),i=min(rows.length-2,Math.floor(f)),s=f-i;
    return rows[i].map((b,j)=>{
      const a=rows[max(i-1,0)][j], c=rows[i+1][j],d=rows[min(i+2,rows.length-1)][j];
      return b+.5*s*(c-a+s*(2*a-5*b+4*c-d+s*(3*b-a-3*c+d)));
    });
  }
  function lathe(p,name,m,rows,n=36,k=24,ripple=0) {
    return grid(p,name,m,n,k,(u,t)=>{
      const a=u*tau,[y,w,d,z=0]=interpolate(rows,t),r=1+ripple*cos(14*a)*t;
      return [w*r*sin(a),y,z+d*r*cos(a)];
    });
  }
  // Loft elliptical sections along a spine with a stable lateral frame.
  function loft(p,name,m,rows,colors,normal=[0,0,1],n=14,k=24) {
    let prev,frame;
    return grid(p,name,m,n,k,(u,t)=>{
      if(prev!==t){
        const b=V(...interpolate(rows,min(t+.0005,1))).sub(V(...interpolate(rows,max(0,t-.0005)))).normalize();
        const x=V(...normal).cross(b).normalize();
        const z=b.clone().cross(x).normalize();
        const [a,y,c,w,d]=interpolate(rows,t);
        frame=[V(a,y,c),x.multiplyScalar(max(.00012,w)),z.multiplyScalar(max(.00012,d??w))];
        prev=t;
      }
      return frame[0].clone().addScaledVector(frame[1],sin(u*tau)).addScaledVector(frame[2],cos(u*tau)).toArray();
    },colors);
  }
  const skin=mat('Apricot','#ffdbc7',.82,0,{emissive:0x9e6c5a,emissiveIntensity:.37});
  const white=mat('Porcelain','#fff9fe');
  const cream=mat('Milk','#fff3dc');
  const dark=mat('Licorice','#252137');
  const ink=mat('Ink','#151322');
  const navy=mat('Midnight','#252a65');
  const gold=mat('Brass','#ffbd4c',.24,.52);
  const chrome=mat('Palladium','#e1e4ff',.18,.76);
  const pink=mat('Bubblegum','#ff247d',.25,.27);
  const hairBase=mat('Honeycomb','#eca33c');
  const hair=mat('Honey silk',0xffffff,.48,0,{vertexColors:true});
  const candy=mat('Lemon','#fff3ad',.37);
  const pearl=mat('Snow','#fffcfa',.32);
  const cheeks=mat('Rouge',0xffffff,.94,0,{vertexColors:true,emissive:0xffb797,emissiveIntensity:.14});

  const head=group(root,'HeadRest',0,1.641,.008);
  const skull=group(head,'Skull',0,.065,.002);
  skull.scale.setScalar(.5);
  sculpt(T,skull,{grid,group,interpolate,cheeks});
  // Translate the entire original 66/34 assembly before binding the back locks.
  const hairOffset=-.0135;
  const style=group(skull,'HairAssembly',0,hairOffset/skull.scale.y);
  const hairRoot=group(style,'Hair',0,.049,-.006);
  hairRoot.scale.set(.94,1,1);
  const shadeAt=(u,t)=>{
    const edge=abs(sin(tau*u)),f=cos(tau*u);
    const streak=abs(sin(53*u+1.6*t));
    const sheen=exp(-((t-.285+.011*cos(u*28))**2)/.00067);
    return new T.Color('#ffe08b').lerp(new T.Color('#db7629'),
      .08*streak**9+max(edge**8*.54,.23-f*.23,t**3*.36))
      .lerp(new T.Color('#fffdda'),(.4+.6*abs(f))*(.59*sheen+.32*exp(-((u-.947)**2)/.00019)+.21*exp(-((t-.63)**2)/.00031)));
  };
  function lock(p,rows,material=hair) {
    return loft(p,'Tress',material,rows,material===hair?shadeAt:null,[0,0,1],18,30);
  }
  egg(hairRoot,'Crown',hairBase,0,.033,-.044,.231,.236,.207);
  // Layered back tresses sweep down from the crown and clear the shoulders.
  const longHair=group(hairRoot,'BackHair');
  for(let i=-4;i<=4;i++){
    const u=i/4,a=u*1.19;
    const bend=.038*cos(8*u)+.046*sin(i*3.8)+.02*u;
    lock(longHair,[
      [.026*u,.25,-.025,.03,.026],
      [.176*sin(a),.171,-.049-.179*cos(a),.056,.039],
      [.227*sin(a),.025,-.032-.222*cos(a),.062,.043],
      [.201*sin(a),-.181,-.042-.145*cos(a),.068,.045],
      [.27*sin(a)+.009*cos(i),-.56,-.211-.093*cos(a),.079,.041],
      [.449*sin(a)+.018*sin(i*4),-.856+bend,-.26+.076*u*u,.094,.035],
      [.451*sin(a)+.023*sin(i*4),-1.067+bend,-.22+.113*u*u,.052,.027],
      [.36*sin(a)+.033*cos(i*4),-1.157+bend,-.22+.129*u*u,.0004,.0004]
    ]);
  }
  // A second, finer tier releases from the longer silhouette.
  for(let i=-3;i<=3;i++){
    const a=i/3,b=.058*sin(i*3.7);
    lock(longHair,[[.13*a,.17,-.209+.044*a*a,.001,.001],
      [.194*a,.02,-.279+.087*a*a,.027,.018],
      [.159*a,-.24,-.245+.093*a*a,.037,.029],
      [.211*a,-.51,-.34+.064*a*a,.035,.019],
      [.42*a,-.784+b,-.292+.083*a*a,.023,.014],
      [.484*a,-.997+b,-.267+.089*a*a,.013,.009],
      [.412*a+.045*cos(i),-1.129+b,-.218+.085*a*a,.001,.001]]);
  }
  // Face frame, ear tufts, hair ribbons and long twin locks.
  for(const s of [-1,1]){
    const side=s<0?'L':'R';
    const flip=rows=>rows.map(([x,...v])=>[s*x,...v]);
    lock(hairRoot,flip([[.064,.228,.038,.027,.019],[.162,.161,.059,.055,.04],
      [.204,.057,.052,.039,.048],[.207,-.051,.043,.032,.043],[.194,-.184,.029,.023,.026],[.215,-.231,.069,.001,.001]]));
    const ear=group(style,'Ear'+side,s*.145,.25,-.044);
    ear.rotation.z=-s*.38;
    lathe(ear,'Ear velvet',ink,[[.143,.001,.001],[.124,.021,.016],[.069,.06,.04],[.004,.081,.046],[-.064,.079,.045],[-.092,.006,.006]]);
    lathe(ear,'Ear inset',dark,[[.12,.0002,.001,.019],[.05,.043,.013,.038],[-.04,.05,.015,.04],[-.074,.001,.001,.02]]);
    egg(skull,'Ear lobe',skin,s*.159,-.054,.015,.033,.049,.023);
    const tail=group(hairRoot,'TailHair'+side,s*.205,.11,-.077);
    for(let i=0;i<3;i++){
      const f=i-1;
      lock(tail,flip([[0,0,0,.018,.02],[.056,-.067,.049*f,.037,.034],[.118+f*.02,-.198,.045*f,.041,.038],[.136+f*.028,-.319,.037*f,.029,.026],[.109+f*.024,-.399,.056*f,.015,.012],[.047+f*.015,-.417+.019*f,.085*f,.0005,.0005]]));
    }
    const bow=group(style,'Bow'+side,s*.217,.18,.074);
    bow.rotation.z=-s*.24;
    for(const j of [-1,1]){
      const wing=group(bow,'Loop');
      wing.rotation.z=j*.4;
      loft(wing,'Satin',ink,[[0,0,0,.012,.01],[j*.025,0,0,.026,.018],[j*.057,0,.008,.036,.025],[j*.075,0,.009,.031,.019],[j*.08,0,.009,.001,.001]]);
      loft(wing,'Silk fold',dark,[[j*.014,0,.015,.001,.001],[j*.043,.003,.023,.008,.005],[j*.073,.012,.018,.001,.001]]);
      const ribbon=group(bow,'Ribbon');
      ribbon.rotation.z=.41*j;
      loft(ribbon,'Tails',j===s?navy:dark,[[0,0,0,.012,.008],[0,-.034,.006,.017,.006],[j*.001,-.103,.024,.021,.004]]);
      wire(ribbon,'Braid',gold,[[-.019,-.095,.026],[0,-.095,.029],[.019,-.095,.026]],.00155);
    }
    egg(bow,'Knot',dark,0,0,.01,.024,.026,.023);
    egg(bow,'Gilt',gold,0,0,.028,.016,.018,.008);
    egg(bow,'Gem',navy,0,0,.032,.013,.015,.009);
    lock(hairRoot,flip([[.046,.237,.037,.016,.01],[.137,.182,.114,.072,.055],[.196,.067,.122,.04,.038],[.206,-.076,.099,.035,.032],[.191,-.167,.103,.025,.023],[.198,-.253,.105,.019,.015],[.235,-.287,.136,.0001,.0001]]));
    lock(hairRoot,flip([[.052,.23,.05,.012,.012],[.11,.164,.152,.067,.05],[.175,.06,.156,.039,.022],[.189,-.058,.134,.018,.016],[.176,-.147,.123,.0002,.0002]]));
  }
  lock(hairRoot,[[.011,.236,.026,.04,.04],[-.051,.2,.121,.076,.063],[-.094,.139,.18,.069,.046],[-.135,.071,.183,.046,.032],[-.151,.018,.164,.015,.009],[-.142,-.004,.166,.0002,.0002]]);
  lock(hairRoot,[[-.009,.227,.077,.041,.036],[-.029,.169,.183,.067,.05],[-.034,.1,.215,.054,.026],[-.018,.038,.218,.032,.014],[.01,-.002,.216,.015,.009],[.04,-.027,.212,.0002,.0002]]);
  lock(hairRoot,[[.034,.236,.06,.046,.038],[.104,.202,.114,.069,.059],[.134,.137,.151,.061,.043],[.157,.055,.166,.034,.021],[.201,-.004,.147,.0002,.0002]]);
  lock(hairRoot,[[.011,.233,.096,.029,.02],[.031,.187,.172,.057,.053],[.056,.11,.209,.058,.037],[.09,.054,.212,.035,.02],[.132,.017,.189,.011,.01],[.15,.016,.176,.0002,.0002]]);
  lock(hairRoot,[[-.008,.246,.049,.016,.016],[.006,.238,.163,.031,.032],[.043,.175,.248,.031,.022],[.099,.101,.253,.022,.018],[.152,.054,.214,.013,.009],[.201,.05,.177,.006,.005],[.233,.091,.135,.0001,.0002]],pearl);

  // Fine, separately modelled locks turn in front of the wider locks.
  const strand=(rows,material=hair)=>loft(hairRoot,'Flyaway',material,rows,material===hair?shadeAt:null,[0,0,1],9,24);
  strand([[-.013,.235,.146,.001],[-.063,.199,.193,.011],[-.091,.141,.221,.012],[-.114,.086,.215,.008],[-.147,.035,.196,.003],[-.176,.008,.17,.0002]]);
  strand([[-.034,.219,.168,.001],[-.061,.137,.236,.007],[-.062,.075,.241,.008],[-.042,.026,.23,.005],[-.016,.007,.215,.00025]]);
  strand([[-.008,.235,.156,.0003],[-.016,.18,.231,.006],[.003,.118,.249,.008],[.037,.066,.246,.006],[.063,.049,.238,.0002]]);
  strand([[.006,.234,.137,.0002],[.04,.188,.245,.008],[.072,.115,.258,.01],[.131,.058,.239,.006],[.171,.039,.201,.0002]],cream);
  strand([[.081,.19,.166,.002],[.141,.126,.207,.013],[.166,.04,.192,.01],[.198,-.018,.168,.004],[.22,-.03,.139,.00015]]);
  strand([[-.03,.233,.141,.001],[-.113,.196,.18,.007],[-.18,.123,.17,.011],[-.205,.052,.14,.004],[-.213,-.015,.106,.00015]]);
  strand([[-.036,.226,.148,.0002],[-.038,.154,.239,.0025],[-.033,.114,.245,.002],[-.024,.098,.242,.0001]],candy);
  strand([[.04,.216,.215,.0002],[.075,.146,.263,.0025],[.118,.086,.254,.002],[.161,.055,.217,.0001]],pearl);
  for(const s of [-1,1]){
    const side=s<0?'L':'R';
    const flip=rows=>rows.map(([x,...v])=>[s*x,...v]);
    strand(flip([[.136,.184,.128,.0001],[.183,.097,.17,.011],[.202,-.04,.152,.017],[.197,-.157,.139,.008],[.164,-.206,.147,.0002]]));
    strand(flip([[.188,.036,.165,.0001],[.19,-.029,.165,.0025],[.197,-.096,.151,.002],[.2,-.12,.15,.0001]]),candy);
    strand(flip([[.167,.046,.178,.0001],[.176,-.053,.161,.006],[.171,-.139,.146,.006],[.184,-.204,.135,.004],[.211,-.24,.139,.0002]]));
    const tail=hairRoot.getObjectByName('TailHair'+side);
    loft(tail,'Wisp',hair,flip([[.015,-.009,.016,.0002],[.094,-.106,.086,.012],[.172,-.202,.084,.013],[.18,-.305,.108,.01],[.124,-.387,.123,.005],[.055,-.403,.094,.0002]]),shadeAt);
    loft(tail,'Wisp',hair,flip([[.026,-.013,.01,.0002],[.102,-.1,-.006,.007],[.188,-.196,.016,.008],[.221,-.292,.033,.008],[.204,-.367,.029,.004],[.159,-.392,.023,.0002]]),shadeAt);
  }

  // Comb the upper locks onto a round crown, without distorting the tips
  // framing the eyes. A single continuous falloff also covers the back layer.
  hairRoot.traverse(o=>{
    if(!o.isMesh||o.parent.name.startsWith('TailHair'))return;
    if(o.geometry===sphere)o.geometry=sphere.clone();
    const p=o.geometry.attributes.position;
    for(let i=0;i<p.count;i++){
      const x=p.getX(i)*o.scale.x,y=p.getY(i)*o.scale.y+o.position.y;
      const top=T.MathUtils.smoothstep(y,.048,.264);
      const z=p.getZ(i)*o.scale.z+o.position.z;
      const lifted=y-(o.name==='Crown'?.017*T.MathUtils.smoothstep(y,.12,.25):0)+top*(.03-.045*(x/.22)**2+.007*exp(-((x/.054)**2)));
      // Let the fringe follow the brow in profile, with room over the temples.
      const inset=o.name==='Crown'?.08*(1-T.MathUtils.smoothstep(y,.01,.09))*max(0,z/.16):0;
      p.setZ(i,(z-inset-.049*top*T.MathUtils.smoothstep(z,.025,.26)-o.position.z)/o.scale.z);
      p.setY(i,(lifted-o.position.y)/o.scale.y);
      p.setX(i,p.getX(i)*(1-.046*top));
    }
    o.geometry.computeVertexNormals();
  });
  // Close the exposed roots between the fringe, ears and rear fan. The
  // whorl sits just below the highest original lock and runs into the cap.
  grid(hairRoot,'Whorl',hair,144,32,(u,t)=>{
    const a=tau*u+.32*(1-t)**2;
    const theta=t*1.64;
    const r=sin(theta)*(1-.17*T.MathUtils.smoothstep(t,.78,1));
    const part=sin(7*tau*u+.4*sin(3*a));
    const ridge=(.003-.007*part**10)*r*T.MathUtils.smoothstep(t,0,.18);
    return [.226*sin(a)*r-.008*(1-r),
      .046+.263*cos(theta)+ridge-.005*(1-r)**5,
      (.218+.018*cos(a))*cos(a)*r-.024+.035*(1-r)];
  },(u,t)=>{
    const seam=sin(7*tau*u+.4*sin(3*(tau*u+.32*(1-t)**2)))**8;
    return new T.Color('#ffdf87').lerp(new T.Color('#e29641'),
      .38*seam+.27*(1-t)**3+.08*sin(45*tau*u)**8);
  });
  const phones=group(style,'Headphones',0,.034);
  phones.scale.set(.935,1.08,1);
  const aqua=mat('Turquoise','#02ddec',.22,.18);
  const clip=(x,y,z,r,turn,material)=>{
    const pin=group(phones,'Hairpin',x,y,z);
    pin.rotation.set(-.22,-.58,turn);
    const shape=new T.Shape();
    for(let i=0;i<=10;i++){
      const q=i%2===0?r:r*.55;
      shape[i===0?'moveTo':'lineTo'](sin(i*PI/5)*q,cos(i*PI/5)*q);
    }
    const g=new T.ExtrudeGeometry(shape,{depth:.003,bevelThickness:.003,bevelSize:.003,bevelSegments:3});
    mesh(pin,'Pin border',g,chrome,0,0,0);
    mesh(pin,'Candy',g,material,0,0,.003).scale.set(.8,.8,.98);
    egg(pin,'Sparkle',pearl,-.13*r,.16*r,.01,.003,.002,.001);
  };
  clip(-.139,.123,.226,.032,.25,pink);
  clip(-.174,.078,.201,.02,-.2,aqua);
  // In headphone space the crown is deeper than it is wide. Sample the
  // fitted arch every 10 degrees, passing between the ears and the bows.
  const radii=[.321,.318,.310,.301,.294,.289,.284,.277,.272,.269];
  const arch=(lift,z)=>Array.from({length:19},(_,i)=>{
    const angle=(i-9)*PI/18;
    const radius=radii[Math.abs(i-9)]+lift;
    return [radius*sin(angle),radius*cos(angle),z+.006*cos(angle)];
  });
  wire(phones,'Headband',ink,arch(0,.030),.017,90);
  wire(phones,'Halo',chrome,arch(.012,.037),.009,90);
  for(const s of [-1,1]){
    const pod=group(phones,s<0?'DriverL':'DriverR',s*.244,-.014,.044);
    pod.rotation.y=s*1.13;
    egg(pod,'Pad',ink,0,0,0,.095,.106,.049);
    egg(pod,'Case',chrome,0,0,.036,.098,.105,.04);
    egg(pod,'Enamel',pink,0,0,.053,.089,.096,.04);
    egg(pod,'Core',dark,0,0,.066,.078,.082,.033);
    mesh(pod,'Trim',new T.TorusGeometry(.069,.006,8,40),chrome,0,0,.084);
    mesh(pod,'Rose rim',new T.TorusGeometry(.079,.003,8,40),pearl,0,0,.078);
    const star=new T.Shape();
    for(let i=0;i<=10;i++){
      const r=i%2===0?.053:.026;
      star[i===0?'moveTo':'lineTo'](sin(i*PI/5)*r,cos(i*PI/5)*r);
    }
    mesh(pod,'Superstar',new T.ExtrudeGeometry(star,{depth:.005,bevelSize:.004,bevelThickness:.004,bevelSegments:3}),chrome,0,0,.097);
    const inlay=mesh(pod,'Star inlay',new T.ExtrudeGeometry(star,{depth:.003,bevelSize:.007,bevelThickness:.007,bevelSegments:4}),pink,0,0,.104);
    inlay.scale.set(.79,.79,1);
    egg(pod,'LED',pearl,0,0,.109,.012,.012,.008);
  }
  const body=group(root,'Body');
  const blouse=[
    [1.564,.043,.041],[1.527,.109,.061],[1.493,.138,.081],[1.435,.143,.102,.01],
    [1.39,.14,.104,.012],[1.322,.127,.095,.005],[1.22,.113,.083],[1.149,.117,.086]
  ].map(([y,w,d,z=0])=>[y,w,d,z]);
  lathe(body,'Blouse',white,blouse,56,40);
  lathe(body,'Neck',skin,[[1.685,.036,.04],[1.603,.034,.036],[1.573,.038,.042],[1.535,.059,.054]]);
  // A low stand with two separately folded leaves. The inner edges meet
  // behind the knot, the tips turn out just above the lace on the placket.
  grid(body,'Stand',white,56,9,(u,v)=>{
    const a=u*tau;
    return [(.043+.022*v)*sin(a),1.582-.016*max(0,cos(a))**3-.05*v,(.046+.021*v)*cos(a)];
  });
  const poplin=mat('Poplin','#fffcff',.86,0,{side:T.DoubleSide});
  const seam=mat('Stitch','#b8a6c0');
  const trim=mat('Braid','#201b2d');
  const fold=[
    [.009,1.552,.064],[.028,1.565,.05],[.046,1.581,.023],[.048,1.584,-.007],
    [.039,1.584,-.032],[.021,1.584,-.045],[0,1.584,-.048]
  ];
  const hem=[
    [.043,1.464,.116],[.071,1.493,.089],[.086,1.525,.057],[.085,1.549,-.005],
    [.069,1.542,-.049],[.04,1.531,-.074],[0,1.528,-.082]
  ];
  for(const s of [-1,1]){
    const leaf=(u,v)=>{
      const [x,y,z]=interpolate(fold,u),[a,b,c]=interpolate(hem,u);
      const roll=sin(PI*v),angle=PI*u;
      return [s*(x+(a-x)*v+.008*roll*sin(angle)),y+(b-y)*v+.004*roll,
        z+(c-z)*v+.014*roll*cos(angle)];
    };
    grid(body,'Collar',poplin,48,22,leaf);
    for(const [name,m,r,offset] of [['Selvedge',seam,.00125,0],['Topstitch',white,.00092,.048]]){
      const edge=Array.from({length:24},(_,i)=>leaf(offset*.47,(1-offset)*i/24));
      for(let i=0;i<=48;i++)edge.push(leaf(offset*.47+(1-offset*.47)*i/48,1-offset));
      wire(body,name,m,edge,r,96);
    }
    // Two rows of bias tape. Sample both sides of each mitre from
    // the same seam so the stripes keep their spacing around the point.
    for(const inset of [.0075,.015]){
      const start=inset/.050,end=1-inset/.102;
      const path=[];
      for(let j=0;j<=32;j++){
        const v=.12+(end-.12)*j/32;
        // Run each end under the knot before opening to full spacing.
        const spread=.38+.62*T.MathUtils.smoothstep(v,.12,.43);
        path.push(leaf(spread*start/(6*(.45+.55*v)),v));
      }
      for(let j=1;j<=84;j++){
        const x=start/(6*(.45+.55*end));
        const u=x+(1-x)*j/84;
        path.push(leaf(u,1-inset/(.102-.044*sin(PI*u)**2)));
      }
      wire(body,'Double stripe',trim,path,.00143,144);
    }
    wire(body,'Turn',white,Array.from({length:49},(_,i)=>leaf(i/48,0)),.0019,52);
  }
  lathe(body,'Tie',dark,[[1.534,.014,.01,.089],[1.494,.015,.009,.108],
    [1.436,.019,.009,.125],[1.369,.032,.01,.129],[1.347,.001,.004,.128]],24,28);
  lathe(body,'Windsor',ink,[[1.558,.005,.004,.075],[1.552,.022,.012,.079],
    [1.542,.021,.015,.084],[1.522,.013,.011,.095],[1.52,.008,.005,.094]],24,16);
  egg(body,'Stud',gold,0,1.543,.099,.006,.006,.003);
  wire(body,'Royal cipher',gold,[[-.015,1.395,.139],[-.011,1.381,.14],[0,1.383,.141],[.011,1.381,.14],[.015,1.395,.139],[.006,1.391,.14],[0,1.401,.141],[-.006,1.391,.14],[-.015,1.395,.139]],.00165,30);
  const wool=mat('Knife pleats',0xffffff,.95,0,{vertexColors:true,side:T.DoubleSide});
  grid(body,'Pleats',wool,192,24,(u,t)=>{
    const a=u*tau,fold=sin(a*12+.23*t);
    const r=1+t*.046*(fold+.36*sin(a*24+.46*t));
    return [(.122+.105*t**1.09)*r*sin(a),1.172-.324*t+.006*t*t*cos(6*a),(.095+.066*t)*r*cos(a)];
  },(u,t)=>new T.Color('#2e2939').lerp(new T.Color('#110e1d'),(.5+.5*cos(12*u*tau+.23*t))**6*(.4+.55*t)));
  lathe(body,'Waistband',ink,[[1.19,.119,.093],[1.165,.127,.097],[1.141,.137,.107]],48,6);
  lathe(body,'Lining',ink,[[.912,.172,.118],[.859,.176,.121],[.859,.001,.001]],48,8);
  for(let i=0;i<4;i++)egg(body,'Pearl',cream,0,1.318-i*.035,.104-i*.005,.005,.005,.005);
  const lace=mat('Lace','#f7eff6',.8,0,{side:T.DoubleSide});
  const cuff=mat('Cuff','#282335');
  const sock=mat('Velvet','#39303c');
  const patent=mat('Patent','#15131e',.19,.29);
  for(const s of [-1,1]){
    const flip=rows=>rows.map(([x,...v])=>[s*x,...v]);
    const side=s<0?'L':'R';
    const sleeve=group(body,'Sleeve'+side);
    loft(sleeve,'Silk',white,flip([
      [.12,1.539,0,.018],[.136,1.495,0,.05],[.146,1.411,-.003,.043],
      [.158,1.315,-.015,.04],[.162,1.276,-.016,.043],[.175,1.254,-.014,.04],
      [.192,1.193,.002,.052],[.225,1.102,.029,.058],[.24,1.076,.038,.048],[.246,1.058,.042,.038]
    ]),null,[0,0,1],24,45);
    loft(sleeve,'Braces',dark,flip([
      [.09,1.161,.075,.011,.004],[.083,1.262,.069,.011,.005],[.084,1.39,.1,.011,.005],
      [.091,1.468,.086,.011,.005],[.105,1.538,.035,.012,.01],[.105,1.541,-.026,.012,.01],
      [.095,1.494,-.077,.012,.008],[.088,1.36,-.076,.012,.006],[.088,1.165,-.076,.012,.006]
    ]));
    egg(sleeve,'Hook',gold,s*.09,1.167,.079,.01,.013,.006);
    // A pleated flounce follows the shoulder line.
    const frill=(u,t)=>{
      const a=t*3.15-.41;
      const wave=sin(a*17);
      const r=.069+u*(.019+.011*wave);
      return [s*(.098+u*(.048+.008*wave+.02*sin(a))+.009*sin(a)),1.47+r*sin(a)+.002*u,(r+.027)*cos(a)];
    };
    grid(sleeve,'Shoulder lace',lace,8,108,frill);
    wire(sleeve,'Scallop trim',white,Array.from({length:120},(_,i)=>frill(1,i/119)),.002,127);
    const ruffle=(u,t)=>[s*(.028+u*.025),1.48-.29*t,.092+.024*sin(PI*(t+.12))+.007*u*sin(64*t)];
    grid(sleeve,'Chest lace',lace,6,84,ruffle);
    for(const u of [0,1])wire(sleeve,'Darts',white,Array.from({length:76},(_,i)=>ruffle(u,i/75)),.0018,84);
    wire(sleeve,'Lace base',white,Array.from({length:65},(_,i)=>frill(0,i/64)),.007,68);
    const wrist=group(sleeve,'Wrist'+side,s*.245,1.064,.041);
    wrist.rotation.z=s*.34;
    lathe(wrist,'Band',cuff,[[.012,.044,.044],[-.034,.043,.043],[-.051,.044,.044],[-.051,.022,.022]],24,9);
    for(const h of [-.009,-.039])lathe(wrist,'Piping',white,[[h,.0448,.0448],[h-.004,.0448,.0448]],24,2);
    egg(wrist,'Button',gold,s*.035,-.024,.025,.005,.005,.005);
    const hand=group(wrist,'Hand'+side,0,-.046,0);
    // +Z is the palm side. The thumb and index share the radial edge,
    // with the shorter little finger tucked in towards the body.
    hand.rotation.order='ZYX';
    hand.rotation.z=s*.105;
    hand.rotation.y=-s*.43;
    hand.scale.set(1.12,1.25,1.12);
    const flesh=(name,rows)=>loft(hand,name,skin,flip(rows),null,[0,0,1],14,20);
    flesh('Palm',[[0,.014,0,.021,.015],[0,-.006,0,.022,.015],
      [.001,-.026,0,.027,.015],[-.001,-.044,.001,.0285,.013],
      [0,-.055,.002,.025,.01],[.003,-.061,.003,.014,.007],[.004,-.064,.004,.0003,.0003]]);
    // Index to little finger. A shallow knuckle arc and progressive flexion.
    for(const [i,[x,fan,len,flex,w]] of [
      [.019,.010,.055,.009,.0071],[.0065,.003,.061,.012,.0074],
      [-.0065,-.004,.056,.016,.0068],[-.019,-.011,.044,.019,.0059]
    ].entries()){
      const y=-.051+(i===3?.005:0);
      const phalanx=(t,d,r)=>[x+fan*t,y-len*t,.002+d*flex,r*w,.96*r*w];
      flesh('Finger'+i,[phalanx(-.16,.01,1.13),phalanx(.15,0,1),
        phalanx(.44,.12,.95),phalanx(.72,.46,.82),phalanx(.91,.8,.76),
        phalanx(.975,.94,.47),phalanx(1,1,.025)]);
    }
    flesh('Thumb',[[.012,-.013,.004,.008,.008],[.020,-.024,.006,.011,.009],
      [.029,-.034,.010,.0095,.008],[.039,-.045,.015,.0076,.0076],
      [.046,-.055,.020,.0063,.0063],[.048,-.059,.022,.0044,.0044],[.049,-.061,.023,.0003,.0003]]);
    loft(body,'Leg'+side,skin,flip([[.081,1.084,0,.061],[.078,.917,.006,.073],[.077,.812,.01,.066],[.077,.72,.01,.058]]));
    loft(body,'Stocking'+side,sock,flip([
      [.077,.773,.011,.064],[.076,.694,.012,.058],[.074,.608,.009,.047],
      [.074,.555,.008,.046],[.074,.515,.002,.043],[.077,.413,-.013,.052],
      [.079,.337,-.018,.049],[.082,.179,-.009,.03],[.082,.092,-.009,.033]
    ]),null,[0,0,1],24,40);
    loft(body,'Stocking hem',dark,flip([[.077,.774,.011,.065],[.077,.736,.011,.064]]),null,[0,0,1],24,5);
    const shoe=group(body,'Loafer'+side,s*.082,0,.032);
    shoe.rotation.y=s*.135;
    lathe(shoe,'Sole',ink,[[.045,.061,.127],[.007,.062,.127],[.002,.057,.121],[.002,.001,.001]],36,9);
    lathe(shoe,'Upper',patent,[[.126,.001,.001,-.039],[.119,.048,.073,-.039],[.094,.058,.103,-.019],[.076,.061,.121,0],[.046,.062,.124,0],[.041,.059,.121,0]],36,16);
    egg(shoe,'Buckle',chrome,0,.118,.033,.015,.002,.006);
    wire(shoe,'Strap',dark,[[-.059,.058,.028],[-.045,.091,.028],[0,.111,.028],[.045,.091,.028],[.059,.058,.028]],.012);
  }
  const tail=group(root,'CatTail',0,1.073,-.091);
  loft(tail,'Tail',ink,[[0,0,0,.024],[.059,-.13,-.112,.027],[.215,-.252,-.194,.028],[.289,-.391,-.214,.026],[.284,-.521,-.181,.026],[.263,-.59,-.145,.025],[.253,-.6,-.139,.001]],null,[0,0,1],16,44);
  egg(tail,'Tip',ink,.264,-.582,-.15,.027,.028,.028);
  return bindCharacter(T,root,hairOffset);
}
