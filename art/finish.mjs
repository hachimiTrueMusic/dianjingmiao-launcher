import * as T from 'three';

// Signed light curves are evaluated in linear RGB. Keep the painted eye layers unlit.
function family(m){
 if(['Honey silk','Lemon','Honeycomb'].includes(m.name))return 'gold';
 if(m.name==='Snow')return 'pearl';
 if(m.name==='Rouge')return 'face';
 if(m.name==='Apricot')return 'skin';
 if(['Porcelain','Milk','Lace','Poplin','Stitch'].includes(m.name))return 'cotton';
 if(['Brass','Palladium','Bubblegum','Turquoise'].includes(m.name))return 'metal';
 return 'satin';
}
const strokes={gold:0xaf6b37,pearl:0xb87472,face:0xb6574b,skin:0xac5443,cotton:0x68506b,satin:0x201728,metal:0x582c53};
function inkFor(tag){
 const mat=new T.MeshBasicMaterial({color:strokes[tag],side:T.BackSide,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:2});
 mat.onBeforeCompile=s=>{
   s.vertexShader=s.vertexShader.replace('#include <project_vertex>',`
     #include <project_vertex>
     vec2 axis=-normalize(transformedNormal).xy;
     ${tag==='face'?`if(position.y>-.095 && position.y<.055 && abs(position.x)<.145 && position.z>.04) {axis=vec2(0.); gl_Position.z+=.005;}`:''}
     float w=${tag==='face'?'.00075':tag==='gold'?'.00051':'.00067'};
     gl_Position.xy+=axis*w*vec2(projectionMatrix[0][0],projectionMatrix[1][1])*length(modelMatrix[1].xyz)*${tag==='gold'||tag==='pearl'||tag==='face'?'2.0':'1.0'};
   `).replace('#if defined ( USE_ENVMAP ) || defined ( USE_SKINNING )','#if 1');
 };
 mat.customProgramCacheKey=()=>tag;
 return mat;
}

export function finish(model,city=true){
 const materials=new Set(),outlines=[],ink=new Map();
 const hidden=new T.MeshBasicMaterial({visible:false});
 const stroke=(m,skinned)=>{
   if(m.side===T.DoubleSide||m.name==='Lace'||m.name==='Stitch'||m.name==='Braid'||(skinned&&m.name==='Honey silk'))return hidden;
   const tag=family(m);
   if(!ink.has(tag))ink.set(tag,inkFor(tag));
   return ink.get(tag);
 };
 const parts=[];
 model.traverse(o=>{if(o.isMesh)parts.push(o)});
 for(const o of parts){
   for(const m of [o.material].flat())if(m.isMeshStandardMaterial)materials.add(m);
   if(!o.isSkinnedMesh&&!/^(Face$|Tress|Ear[ _]?velvet|Palm|Finger|Thumb|Satin|Tails|Case|Pad|Knot|Enamel|Wisp|Body)/.test(o.name))continue;
   const outlineMaterial=m=>stroke(m,o.isSkinnedMesh);
   const mat=Array.isArray(o.material)?o.material.map(outlineMaterial):outlineMaterial(o.material);
   if(mat===hidden)continue;
   const line=o.isSkinnedMesh?new T.SkinnedMesh(o.geometry,mat):new T.Mesh(o.geometry,mat);
   if(o.isSkinnedMesh){
     line.bind(o.skeleton,o.bindMatrix);
     line.frustumCulled=false;
   }
   line.name='Contour';
   line.renderOrder=2;
   o.add(line);
   outlines.push(line);
 }
 for(const m of materials){
   const kind=family(m);
   const hair=kind==='gold'||kind==='pearl',skin=kind==='face'||kind==='skin';
   m.customProgramCacheKey=()=>kind+city;
   m.onBeforeCompile=shader=>{
     shader.vertexShader='varying vec2 brush; varying vec3 localPt;\n'+shader.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\n brush=uv; localPt=position;');
     shader.fragmentShader='varying vec2 brush; varying vec3 localPt;\n'+shader.fragmentShader
      .replace('#include <shadowmap_pars_fragment>', '#include <shadowmap_pars_fragment>\n#include <shadowmask_pars_fragment>')
      .replace('#include <opaque_fragment>',`
        vec3 albedo=diffuseColor.rgb;
        vec3 N=normal;
        float nl=dot(N,normalize(vec3(-.45,.79,.93)));
        float nz=clamp(N.z,0.,1.);
        float shadow=getShadowMask();
        float band=smoothstep(.06,.14,nl);
        vec3 spill=${city?'vec3(1.,.37,.63)':'vec3(.32,.82,1.)'};
        float rim=smoothstep(.6,.86,1.-nz)*smoothstep(.11,.77,N.x+.48*N.y);
        ${skin?`
          float shade=smoothstep(-.44,-.26,nl);
          ${kind==='face'?`
            float orbit=length((vec2(abs(localPt.x),localPt.y)-vec2(.088,-.026))/vec2(.067,.049));
            shadow=mix(1.,shadow,smoothstep(.82,1.32,orbit));
          `:''}
          vec3 tint=mix(vec3(.93,.52,.53),vec3(1.015,.996,1.025),shade);
          tint*=mix(vec3(1.,.72,.68),vec3(1.),shadow);
          outgoingLight=albedo*tint*(.966+.059*nl);
          // Use the skin's emissive channel for soft fill under hair and
          // the chin. Fade on lit skin to preserve blush and avoid clipping.
          float occlusion=1.-shadow*shade;
          vec3 glow=totalEmissiveRadiance*vec3(.48,1.35,1.95);
          outgoingLight+=glow*(.11+.89*occlusion)+vec3(.014,.002,.001)*nz;
          outgoingLight+=rim*spill*.14;
          outgoingLight*=mix(vec3(.73,.48,.42),vec3(1.),smoothstep(.0,.12,nz));
        `:hair?`
          float u=brush.x;
          float flow=.5+.5*cos(103.*u+sin(33.*u)*1.3+.9*brush.y);
          float glint=pow(flow,4.);
          float lit=smoothstep(.15,.23,nl);
          vec3 shadowInk=${kind==='gold'?'vec3(.94,.485,.52)':'vec3(.72,.61,.76)'};
          vec3 color=mix(shadowInk,vec3(1.04,1.01,1.055),lit);
          color*=mix(vec3(.93,.69,.58),vec3(1.),shadow);
          color*=.92+.095*nl+.05*glint;
          float ribbon=abs(N.y+.14*N.x-.435+.045*glint);
          float shine=(1.-smoothstep(.018,.083,ribbon))*.46+.27*exp(-27.*ribbon*ribbon);
          shine*=smoothstep(.43,.75,nl)*(.57+.43*flow);
          outgoingLight=albedo*color+vec3(.34,.36,.29)*shine;
          outgoingLight+=rim*spill*.25;
          outgoingLight*=mix(vec3(.61,.40,.42),vec3(1.),smoothstep(0.,.155,nz));
        `:kind==='cotton'?`
          vec3 curve=mix(vec3(.56,.54,.73),vec3(.977,.966,1.),band);
          outgoingLight=albedo*curve*(.936+.086*nl)*mix(vec3(.73,.68,.81),vec3(1.),shadow)+rim*spill*.17;
        `:kind==='metal'?`
          vec3 reflected=reflect(vec3(0.,0.,-1.),N);
          float sky=reflected.y+.18*reflected.x;
          vec3 refl=mix(vec3(.22,.10,.24),vec3(1.12,1.11,1.17),smoothstep(-.09,.08,sky));
          refl+=.76*smoothstep(.21,.87,-sky)*spill;
          float strip=1.-smoothstep(.082,.135,abs(sky-.43));
          outgoingLight=albedo*refl+vec3(.94,1.,1.)*(.75*strip+.47*pow(max(0.,nl),32.))+.26*rim*spill;
        `:`
          float velvet=pow(1.-nz,3.);
          vec3 satin=vec3(.036,.031,.072)*smoothstep(.49,.67,nl);
          outgoingLight=albedo*mix(.53,1.04,band)+satin*.41+velvet*vec3(.049,.035,.059);
          outgoingLight*=mix(.63,1.,shadow);
          outgoingLight+=rim*spill*.155;
        `}
        #include <opaque_fragment>
      `);
   };
 }
 return outlines;
}
