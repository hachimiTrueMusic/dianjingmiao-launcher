import * as T from 'three';

const vertexShader = `
varying vec3 N;
varying vec2 st;
void main(){
  N = normalMatrix * normal;
  st = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
}`;

// Analytic studio: large strip lights, a dark horizon and pink/cyan bounce cards.
// Values are authored in display RGB for the output canvas.
const studio = `
varying vec3 N;
varying vec2 st;
uniform float time;
uniform vec2 cursor;
vec3 chrome(vec3 n){
  vec3 r=reflect(normalize(vec3(cursor*.13,-1.)),n);
  float h=r.y+.17*sin(r.x*4.+r.z*3.)+.075*cos(3.*r.z);
  vec3 silver=mix(vec3(.16,.10,.26),vec3(.97,.93,1.),smoothstep(-.19,.65,h));
  silver=mix(silver,vec3(.61,.58,.78),smoothstep(.57,.96,h));
  silver=mix(silver,vec3(.99,.80,.96),1.-smoothstep(-.55,-.14,h));
  silver=mix(silver,vec3(.35,.27,.55),1.-smoothstep(-1.,-.65,h));
  silver+=.36*vec3(.1,.92,1.)*pow(max(0.,dot(r,normalize(vec3(-1.,.14,.25)))),6.);
  silver+=vec3(.86,.04,.37)*pow(max(0.,dot(r,normalize(vec3(1.,-.24,.2)))),7.);
  silver=mix(silver,vec3(1.,.99,1.),1.-smoothstep(.035,.063,abs(h-.28)));
  silver=mix(silver,vec3(.16,.11,.27),1.-smoothstep(.02,.055,abs(h+.74)));
  float strip=abs(r.x+r.y*.42+.48);
  silver+=.74*(1.-smoothstep(.06,.115,strip))*smoothstep(.01,.5,r.z);
  silver+=.8*(1.-smoothstep(.008,.036,abs(r.x-.86)));
  return silver+vec3(.85)*pow(1.-abs(n.z),3.);
}`;

function metal(pink=false) {
  return new T.ShaderMaterial({
    uniforms:{cursor:{value:new T.Vector2()},time:{value:0}, candy:{value:+pink}},
    vertexShader,fragmentShader:studio+`
    uniform float candy;
    void main(){
      vec3 n=normalize(N);
      vec3 foil=chrome(n);
      float f=smoothstep(.79,1.09,foil.g);
      vec3 jelly=vec3(.89,.004,.36)*(.45+foil.r*.72)+vec3(.19,.17,.2)*foil;
      jelly+=vec3(.51,.21,.45)*pow(1.-max(0.,n.z),2.);
      gl_FragColor=vec4(mix(foil,mix(jelly,vec3(1.,.95,1.),f),candy),1.);
    }`
  });
}

// Rounded outlines lofted into soft, inflated shells with a watertight equator.
function balloon(heart) {
  const rim = new T.Shape();
  if(heart) {
    rim.moveTo(0,.58);
    rim.bezierCurveTo(-.77,1.54,-1.83,.26,0,-1);
    rim.bezierCurveTo(1.83,.26,.77,1.54,0,.58);
  } else {
    const pt=i=>new T.Vector2(-Math.sin(i*Math.PI/5),Math.cos(i*Math.PI/5)).multiplyScalar(i%2?.50:1.12);
    rim.moveTo(...pt(0).lerp(pt(1),.22));
    for(let i=1;i<=10;i++) {
      rim.lineTo(...pt(i).lerp(pt(i-1),.22));
      rim.quadraticCurveTo(...pt(i),...pt(i).lerp(pt(i+1),.22));
    }
  }
  const count=150, rings=30, pos=[],idx=[], edge=rim.getSpacedPoints(count);
  for(let j=0;j<=rings;j++){
    const a=(j/rings-.5)*Math.PI,s=Math.cos(a);
    for(let i=0;i<count;i++){
      const p=edge[i],x=p.x*s,y=p.y*s;
      const k=heart?1:1+.91*(.65/p.length()-1)*(1-s*s);
      pos.push(x*k,y*k,Math.sin(a)*(heart?.42:.33)*(1+s*s*s*(p.length()-.77)*.48));
      if(j){
        const u=j*count+i,v=j*count+(i+1)%count;
        idx.push(u-count,v-count,u,u,v-count,v);
      }
    }
  }
  const g=new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute(pos,3));
  g.setIndex(idx);g.computeVertexNormals();
  return g;
}

function vinyl(){
  const g=new T.Group();
  const surface=new T.ShaderMaterial({uniforms:{cursor:{value:new T.Vector2()},time:{value:0}},
    side:T.DoubleSide,vertexShader,fragmentShader:studio+`
    void main(){
      vec2 d=st*2.-1.;
      float radius=length(d);
      float angle=atan(d.y,d.x);
      float shift=time*.085+cursor.x*.17-cursor.y*.1;
      float t=angle+shift;
      vec3 base=vec3(.79,.79,.89)+.17*cos(3.*t+radius*1.4);
      vec3 rainbow=0.55+.45*cos(6.283*(.5+vec3(.0,.333,.666)+sin(t*2.)*1.59+.34*radius));
      float lobe=pow(abs(cos(2.*t-.8)),3.);
      vec3 col=mix(base,rainbow,lobe*.88);
      col+=.22*cos(t*6.+.6)*vec3(.22,.55,.68);
      col+=.65*pow(abs(sin(t*3.+.77)),58.);
      col+=.52*pow(abs(cos(t*3.-.92)),125.);
      col+=.039*cos(radius*645.)+.02*cos(radius*277.);
      if(radius>.966||radius<.39) col=chrome(normalize(vec3(d.xy,.7)));
      if(radius>.986||abs(radius-.95)<.002||abs(radius-.359)<.005) col=vec3(1.);
      if(radius<.31) col=mix(vec3(.2,.07,.32),col,.75);
      if(radius<.26) col=vec3(.98,.07,.52);
      gl_FragColor=vec4(col,1.);
    }`});
  const disc=new T.Mesh(new T.RingGeometry(.16,1,192),surface);
  g.add(disc);
  for (const r of [1,.16]) g.add(new T.Mesh(new T.TorusGeometry(r,.009,10,168),metal()));
  return g;
}

function add(group,obj,x,y,z,r,rx,ry,rz){
  group.add(obj);
  obj.position.set(x-640,360-y,z);
  obj.scale.setScalar(r);
  obj.rotation.set(rx,ry,rz);
  return obj;
}

export function popProps(group) {
  const star=balloon(false), silver=metal(), pink=metal(true);
  const disc=add(group,vinyl(),845,380,-1480,391,-.35,-.21,.33);
  const extra=add(group,vinyl(),143,31,-480,124,1.08,-.4,.27);
  const shapes=[
    add(group,new T.Mesh(star,silver),568,140,315,96,.20,-.22,-.26),
    add(group,new T.Mesh(star,silver),1220,248,324,60,-.18,.44,.19),
    add(group,new T.Mesh(star,silver),609,589,350,92,.23,-.31,.35),
    add(group,new T.Mesh(star,pink),11,383,40,69,-.26,.38,.11),
    add(group,new T.Mesh(balloon(true),pink),1195,572,399,93,.24,-.42,-.29),
    add(group,new T.Mesh(star,pink),1208,116,-412,47,.2,-.31,-.27)
  ];
  // Elliptical sweep in front of the shoulders, behind the turntable.
  const hoop=add(group,new T.Mesh(new T.TorusGeometry(1,.014,16,192),silver),896,342,-795,517,1.19,-.28,.28);
  hoop.rotation.order='ZXY';
  const anchors=shapes.map(m=>m.clone(false));
  return (t,x,y)=>{
    hoop.rotation.x=1.17+y*.03+.016*Math.sin(.62*t);
    disc.rotation.z=.24+t*.052;
    extra.rotation.z=.33-t*.11;
    shapes.forEach((m,i)=>{
      const a=anchors[i],v=t*.8+i*1.41;
      m.rotation.set(a.rotation.x+.16*y+.11*Math.sin(v*.61),a.rotation.y+x*.3+.16*Math.cos(v),a.rotation.z+.14*Math.sin(v*.48));
      m.position.y=a.position.y+8*Math.sin(v)+y*12;
      m.position.x=a.position.x+x*13;
    });
  };
}
