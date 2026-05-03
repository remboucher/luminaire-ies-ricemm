import { useState, useCallback, useRef, useEffect, useMemo } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// IES PARSER
// ─────────────────────────────────────────────────────────────────────────────
function parseIES(text) {
  try {
    const lines = text.split(/\r?\n/).map(l => l.trim());
    const keywords = {};
    lines.forEach(l => {
      const m = l.match(/^\[([A-Z_0-9]+)\]\s*(.*)/i);
      if (m) keywords[m[1].toUpperCase()] = m[2].trim();
    });

    // Detect IES version from first line
    const iesnaver = lines[0]?.startsWith("IESNA") ? lines[0].trim() : null;

    // CCT detection — standard fields first
    let detectedCCT = null;
    for (const key of ["CCT","COLORTEMP","COLORTEMPERATURE","COLOR_TEMP","LAMP_CCT"]) {
      if (keywords[key]) { const m=keywords[key].match(/(\d{3,5})\s*[Kk]?/); if(m&&+m[1]>=1400&&+m[1]<=10000){detectedCCT=+m[1];break;} }
    }
    if (!detectedCCT) {
      for (const key of ["LAMP","DESCRIPTION","LUMINAIRE","TEST","MANUFAC","LUMCAT","LAMPCAT"]) {
        if (!keywords[key]) continue;
        const val = keywords[key];

        // Full K values: 2200K, 3000K, etc.
        const mFull = val.match(/(\d{3,5})\s*[Kk]/);
        if (mFull && +mFull[1]>=1400 && +mFull[1]<=10000) { detectedCCT=+mFull[1]; break; }

        // Short manufacturer codes (case-insensitive, word-boundary aware)
        const shortCodes = [
          [/\bPCAMBRE?\b|\bPC[\s-]?AMB\b/i,   1800],
          [/\bAMBER?\b|\bAMB\b/i,              1800],
          [/\b18K\b/i,                          1800],
          [/\b20K\b/i,                          2000],
          [/\b22K\b/i,                          2200],
          [/\b27K\b/i,                          2700],
          [/\b30K\b/i,                          3000],
          [/\b35K\b/i,                          3500],
          [/\b40K\b/i,                          4000],
          [/\b50K\b/i,                          5000],
          [/\b57K\b/i,                          5700],
          [/\b65K\b/i,                          6500],
        ];
        let found = false;
        for (const [re, k] of shortCodes) {
          if (re.test(val)) { detectedCCT = k; found = true; break; }
        }
        if (found) break;
      }
    }

    // CRI detection
    let detectedCRI = null;
    for (const key of ["CRI","COLORRENDERING","COLOR_RENDERING"]) {
      if (keywords[key]) { const m=keywords[key].match(/(\d{2,3})/); if(m&&+m[1]>=0&&+m[1]<=100){detectedCRI=+m[1];break;} }
    }
    if (!detectedCRI && keywords["LAMP"]) {
      const m=keywords["LAMP"].match(/(?:IRC|CRI|Ra)\s*=?\s*(\d{2,3})/i); if(m) detectedCRI=+m[1];
    }

    // Build structured metadata object
    const meta = {
      version:    iesnaver || null,
      manufac:    keywords["MANUFAC"] || keywords["MANUFACTURER"] || null,
      luminaire:  keywords["LUMINAIRE"] || keywords["DESCRIPTION"] || null,
      lumcat:     keywords["LUMCAT"] || keywords["LUMCATALOG"] || null,
      lamp:       keywords["LAMP"] || null,
      lampcat:    keywords["LAMPCAT"] || keywords["LAMPCATALOG"] || null,
      ballast:    keywords["BALLAST"] || null,
      ballastcat: keywords["BALLASTCAT"] || null,
      driver:     keywords["DRIVER"] || null,
      drivercat:  keywords["DRIVERCAT"] || null,
      test:       keywords["TEST"] || null,
      testlab:    keywords["TESTLAB"] || keywords["LABORATORY"] || null,
      testdate:   keywords["TESTDATE"] || keywords["DATE"] || null,
      issue:      keywords["ISSUE"] || keywords["REVISION"] || null,
      power:      keywords["POWER"] || keywords["WATTAGE"] || keywords["INPUT"] || null,
      other:      keywords["OTHER"] || keywords["MORE"] || null,
      cct:        keywords["CCT"] ? `${keywords["CCT"]} K` : null,
      cri:        detectedCRI ? `${detectedCRI}` : (keywords["CRI"] || null),
      maintcat:   keywords["MAINTCAT"] || null,
    };

    // Try to extract wattage from POWER/LAMP if not already numeric
    if (!meta.power && keywords["LAMP"]) {
      const m=keywords["LAMP"].match(/(\d+(?:\.\d+)?)\s*[Ww]/);
      if (m) meta.power = `${m[1]} W (LAMP)`;
    }
    const tiltIdx = lines.findIndex(l => l.startsWith("TILT="));
    if (tiltIdx===-1) return { error:"Fichier IES invalide : ligne TILT= introuvable." };
    let dataIdx=tiltIdx+1;
    if (lines[tiltIdx]==="TILT=INCLUDE") dataIdx+=3;
    const nums=[];
    for (let i=dataIdx;i<lines.length;i++)
      for (const p of lines[i].split(/[\s,]+/)) if(p!==""&&!isNaN(+p)) nums.push(+p);
    if (nums.length<13) return { error:"Données numériques insuffisantes." };
    let k=0;
    const numLamps=nums[k++],lumensPerLamp=nums[k++],multiplier=nums[k++];
    const numV=nums[k++]|0,numH=nums[k++]|0,photType=nums[k++]|0;
    k+=4;
    const ballastFactor=nums[k++]; k++;
    const inputWatts=nums[k++];
    // Declared total lumens (from integrating sphere measurement, if present)
    let declaredLm = null;
    for (const k of ['_TOTALLUMINAIRELUMENS','_TOTALLUMENS','TOTALLUMINAIRELUMENS','LUMINAIRELUMENS']) {
      if (keywords[k]) { const v=parseFloat(keywords[k]); if(!isNaN(v)&&v>0){declaredLm=v;break;} }
    }
    // Also try parsing from lamp lumens × ballast if no explicit field
    if (!declaredLm && lumensPerLamp > 0) declaredLm = lumensPerLamp * numLamps * ballastFactor;

    if(numV<1||numH<1) return { error:`Angles invalides.` };
    const vertAngles=nums.slice(k,k+numV); k+=numV;
    const horizAngles=nums.slice(k,k+numH); k+=numH;
    const candela=[];
    for(let h=0;h<numH;h++){ candela.push(nums.slice(k,k+numV).map(v=>v*multiplier*ballastFactor)); k+=numV; }
    const maxCD=Math.max(...candela.flat());
    return { keywords,meta,detectedCCT,detectedCRI,declaredLm,numLamps,lumensPerLamp,multiplier,ballastFactor,numV,numH,photType,vertAngles,horizAngles,candela,watts:inputWatts*ballastFactor,maxCD };
  } catch(e) { return { error:`Erreur : ${e.message}` }; }
}

function getCD(ies,vDeg,hDeg) {
  const{vertAngles,horizAngles,candela,numH,numV}=ies;
  const vC=Math.max(vertAngles[0],Math.min(vertAngles[numV-1],vDeg));
  let vi=0; while(vi<numV-2&&vertAngles[vi+1]<vC) vi++;
  const vSpan=vertAngles[vi+1]-vertAngles[vi],vt=vSpan>0?(vC-vertAngles[vi])/vSpan:0;
  if(numH===1) return candela[0][vi]*(1-vt)+candela[0][vi+1]*vt;
  const maxH=horizAngles[numH-1];
  let h=((hDeg%360)+360)%360;
  if(maxH<=90){h=h%180;if(h>90)h=180-h;}else if(maxH<=180){if(h>180)h=360-h;}
  h=Math.max(horizAngles[0],Math.min(maxH,h));
  let hi=0; while(hi<numH-2&&horizAngles[hi+1]<h) hi++;
  const hSpan=horizAngles[hi+1]-horizAngles[hi],ht=hSpan>0?(h-horizAngles[hi])/hSpan:0;
  const a=candela[hi][vi]*(1-vt)+candela[hi][vi+1]*vt;
  const b=candela[hi+1][vi]*(1-vt)+candela[hi+1][vi+1]*vt;
  return a*(1-ht)+b*ht;
}

// ─────────────────────────────────────────────────────────────────────────────
// TOTAL LUMENS — correct formula per IES photometric type
// Type C (photType=1): vertical angles from NADIR (0°=down, 90°=horiz, 180°=up)
//   solid angle element: sin(θ)dθ  → zonal factor = cos(θ0)-cos(θ1)
// Type A/B (photType=2/3): vertical angles from HORIZONTAL (-90°=down, 0°=horiz, +90°=up)
//   solid angle element: cos(α)dα  → zonal factor = sin(α1)-sin(α0)
//   horizontal 0-90° range → bilateral symmetry → ×2
// ─────────────────────────────────────────────────────────────────────────────
function calcTotalLumens(ies) {
  const { vertAngles, horizAngles, candela, numH, numV, photType } = ies;
  const isTypeC = (photType === 1 || photType === 0 || photType === undefined);

  if (isTypeC) {
    // TYPE C: angles from nadir, kernel = sin(θ)dθ = cos(θ0)-cos(θ1)
    if (numH === 1) {
      let sum = 0;
      for (let v = 0; v < numV-1; v++) {
        const t0=vertAngles[v]*Math.PI/180, t1=vertAngles[v+1]*Math.PI/180;
        sum += ((candela[0][v]+candela[0][v+1])/2)*(Math.cos(t0)-Math.cos(t1));
      }
      return 2*Math.PI*sum;
    }
    let sum = 0;
    for (let h = 0; h < numH-1; h++) {
      const p0=horizAngles[h]*Math.PI/180, p1=horizAngles[h+1]*Math.PI/180, dp=p1-p0;
      for (let v = 0; v < numV-1; v++) {
        const t0=vertAngles[v]*Math.PI/180, t1=vertAngles[v+1]*Math.PI/180;
        sum += ((candela[h][v]+candela[h][v+1]+candela[h+1][v]+candela[h+1][v+1])/4)*(Math.cos(t0)-Math.cos(t1))*dp;
      }
    }
    const hRange = horizAngles[numH-1]-horizAngles[0];
    return sum*(360/Math.max(hRange,1));

  } else {
    // TYPE A / B: angles from horizontal, kernel = cos(α)dα = sin(α1)-sin(α0)
    // Horizontal 0-90° → bilateral symmetry → ×2
    const hRange = horizAngles[numH-1]-horizAngles[0];
    const hSym = hRange <= 0 ? 2*Math.PI : (2*Math.PI/2) / (hRange*Math.PI/180); // bilateral: ×2 over full circle
    // Simpler: bilateral symmetry for 0-90° → covers half the circle (0-180°), then ×2 for other half = ×2 total
    const symmFactor = hRange > 0 ? (2 * Math.PI) / (2 * hRange * Math.PI/180) : 1;
    // = 360/(2×hRange) … for hRange=90 → ×2; for hRange=180 → ×1

    if (numH === 1) {
      let sum = 0;
      for (let v = 0; v < numV-1; v++) {
        const a0=vertAngles[v]*Math.PI/180, a1=vertAngles[v+1]*Math.PI/180;
        sum += ((candela[0][v]+candela[0][v+1])/2)*(Math.sin(a1)-Math.sin(a0));
      }
      return 2*Math.PI*sum;
    }
    let sum = 0;
    for (let h = 0; h < numH-1; h++) {
      const b0=horizAngles[h]*Math.PI/180, b1=horizAngles[h+1]*Math.PI/180, db=b1-b0;
      for (let v = 0; v < numV-1; v++) {
        const a0=vertAngles[v]*Math.PI/180, a1=vertAngles[v+1]*Math.PI/180;
        sum += ((candela[h][v]+candela[h][v+1]+candela[h+1][v]+candela[h+1][v+1])/4)*(Math.sin(a1)-Math.sin(a0))*db;
      }
    }
    return symmFactor * sum;
  }
}

function calcULR(ies,tiltDeg) {
  const isTypeC = (ies.photType===1 || ies.photType===0 || !ies.photType);

  if (isTypeC) {
    // Type C: theta from nadir (0°=down … 180°=up), phi azimuthal
    const a=tiltDeg*Math.PI/180,sinA=Math.sin(a),cosA=Math.cos(a);
    const NT=360,NP=90,dT=Math.PI/NT,dP=(2*Math.PI)/NP;
    const cos80=Math.cos(80*Math.PI/180); // ≈ 0.1736 — world-space threshold for 80-90° zone
    let above=0,total=0,lm8090=0;
    for(let ti=0;ti<NT;ti++){
      const theta=(ti+0.5)*dT,sinT=Math.sin(theta),cosT=Math.cos(theta),tDeg=theta*180/Math.PI,dO=sinT*dT*dP;
      for(let pi=0;pi<NP;pi++){
        const phi=(pi+0.5)*dP,pDeg=phi*180/Math.PI,wz=sinT*Math.cos(phi)*sinA-cosT*cosA;
        const lm=getCD(ies,tDeg,pDeg)*dO;
        total+=lm;
        if(wz>0) above+=lm;
        if(wz>=-cos80&&wz<=0) lm8090+=lm; // world-space 80-90° from nadir (near horizontal, below)
      }
    }
    return { above,total,lm8090,ulr:total>0?above/total:0 };

  } else {
    // Type A/B: alpha = elevation from horizontal (-90° to +90°), beta = horizontal rotation
    // Tilt T: positive = aim upward, negative = aim downward
    // Rotation of luminaire by +T around Y-axis → world_z = sin(α)·cos(T) + cos(α)·cos(β)·sin(T)
    const T=tiltDeg*Math.PI/180,sinT=Math.sin(T),cosT=Math.cos(T);
    const NA=360,NB=90,dA=Math.PI/NA,dB=(Math.PI/2)/NB;
    const cos80=Math.cos(80*Math.PI/180);
    let above=0,total=0,lm8090=0;
    for(let ai=0;ai<NA;ai++){
      const alpha=-Math.PI/2+(ai+0.5)*dA,alpha_deg=alpha*180/Math.PI;
      const cosAl=Math.cos(alpha),sinAl=Math.sin(alpha);
      for(let bi=0;bi<NB;bi++){
        const beta=(bi+0.5)*dB,beta_deg=beta*180/Math.PI;
        const wz=sinAl*cosT + cosAl*Math.cos(beta)*sinT;
        const lm=getCD(ies,alpha_deg,beta_deg)*cosAl*dA*dB*2;
        total+=lm;
        if(wz>0) above+=lm;
        if(wz>=-cos80&&wz<=0) lm8090+=lm; // world-space 80-90° from nadir
      }
    }
    return { above,total,lm8090,ulr:total>0?above/total:0 };
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// BUG RATING & IESNA CUTOFF
// ─────────────────────────────────────────────────────────────────────────────
function avgCdAtAngle(ies,vDeg) {
  let sum=0;
  for(let h=0;h<ies.numH;h++){let vi=ies.vertAngles.findIndex(a=>a>=vDeg);if(vi<0)vi=ies.numV-1;sum+=ies.candela[h][vi];}
  return sum/ies.numH;
}

function calcPhotometricClass(ies) {
  const{maxCD,vertAngles,candela,numH,numV}=ies;
  if(maxCD===0) return { cutoff:"—",bug:{B:0,U:0,G:0,bugLm:{}},cd90pct:"0.00",cd80pct:"0.00" };
  const cd90=avgCdAtAngle(ies,90),cd80=avgCdAtAngle(ies,80);
  const r90=cd90/maxCD,r80=cd80/maxCD;
  let cutoff;
  if(cd90===0&&r80<=0.10) cutoff="Full Cutoff";
  else if(r90<=0.025&&r80<=0.10) cutoff="Cutoff";
  else if(r90<=0.05&&r80<=0.20) cutoff="Semi-Cutoff";
  else cutoff="Non-Cutoff";

  // U from ULR at tilt=0
  const ulr0=calcULR(ies,0).ulr;
  const U=ulr0===0?0:ulr0<=0.001?1:ulr0<=0.005?2:ulr0<=0.010?3:ulr0<=0.025?4:5;

  // Compute lm in BUG angular zones (type C symmetry assumption)
  // B zones: 90-180° (backward hemisphere in IES type C) — for street lights: 90-180° vertical at azimuth 90-270°
  // U zones: 90-180° vertical all azimuths (above horiz)
  // G zones: 60-90° vertical (near-horizontal)
  let lmTotal=0,lm6090=0,lm8090=0,lm090=0;
  for(let h=0;h<numH;h++){
    for(let v=0;v<numV-1;v++){
      const t0=vertAngles[v]*Math.PI/180,t1=vertAngles[v+1]*Math.PI/180;
      const zone=((candela[h][v]+candela[h][v+1])/2)*(Math.cos(t0)-Math.cos(t1));
      lmTotal+=zone;
      if(vertAngles[v]>=60&&vertAngles[v+1]<=90) lm6090+=zone;
      if(vertAngles[v]>=80&&vertAngles[v+1]<=90) lm8090+=zone;
      if(vertAngles[v]>=0&&vertAngles[v+1]<=90) lm090+=zone;
    }
  }
  // G: 60-90° zone as fraction of total
  const gR=lmTotal>0?lm6090/lmTotal:0;
  const G=gR===0?0:gR<=0.02?1:gR<=0.05?2:gR<=0.10?3:gR<=0.20?4:5;
  // B proxy: near-horizontal at 80-90° (backlight correlates with spread)
  const bR=(r80+r90)/2;
  const B=bR===0?0:bR<=0.01?1:bR<=0.05?2:bR<=0.15?3:bR<=0.30?4:5;

  return { cutoff,bug:{B,U,G},cd90pct:(r90*100).toFixed(2),cd80pct:(r80*100).toFixed(2),
    lmFrac:{ above:lmTotal>0?lm090/lmTotal:0, horiz60_90:lmTotal>0?lm6090/lmTotal:0, horiz80_90:lmTotal>0?lm8090/lmTotal:0 } };
}

// ─────────────────────────────────────────────────────────────────────────────
// REGULATORY DATA
// ─────────────────────────────────────────────────────────────────────────────
const ZONES=[
  {id:"z1",label:"Zone 1 — HSF / Granit",mrc:"hsg",heightThreshold:3.5,regl:"RCI 469-18 (HSF) · RCI 2020-11 (Granit)"},
  {id:"z2",label:"Zone 2 — HSF / Granit",mrc:"hsg",heightThreshold:5.0,regl:"RCI 469-18 (HSF) · RCI 2020-11 (Granit)"},
  {id:"sh",label:"Sherbrooke",            mrc:"sh", heightThreshold:7.0,regl:"Règl. n° 1200, Chap. 14"},
];

const USAGES=[
  {id:"residentiel",  label:"Résidentiel",                                                  maxCCT:2200,rz:null,  cctExemptMrc:[]},
  {id:"rue",          label:"Éclairage routier / rue / piéton",                             maxCCT:2200,rz:null,  cctExemptMrc:[]},
  {id:"entree_bat",   label:"Entrée de bâtiment (HSF / Granit)",                            maxCCT:2200,rz:"hsg", cctExemptMrc:[]},
  {id:"entree_sh",    label:"Entrée de bâtiment sans marquise (Sherbrooke)",                maxCCT:3000,rz:"sh",  cctExemptMrc:[]},
  {id:"entree_sh_mq", label:"Entrée de bâtiment avec marquise / porte cochère (Sherbrooke)", maxCCT:3000,rz:"sh",  cctExemptMrc:[]},
  {id:"perimetre",    label:"Périmètre de bâtiment (5 m)",                                  maxCCT:2200,rz:null,  cctExemptMrc:[]},
  {id:"stationnement",label:"Stationnement extérieur",                                      maxCCT:2200,rz:null,  cctExemptMrc:[]},
  {id:"entreposage",  label:"Aire d'entreposage",                                           maxCCT:2200,rz:null,  cctExemptMrc:[]},
  {id:"etalage",      label:"Aire d'étalage commercial",                                    maxCCT:3000,rz:null,  cctExemptMrc:[]},
  {id:"pompe",        label:"Pompe à essence / station-service",                            maxCCT:4000,rz:null,  cctExemptMrc:[]},
  {id:"sport",        label:"Terrain de sport",                                              maxCCT:4000,rz:null,  cctExemptMrc:["sh"]},
  {id:"manut",        label:"Manutention / chargement / travail",                           maxCCT:2200,rz:null,  cctExemptMrc:[]},
  {id:"miseenlumiere",label:"Mise en lumière / bâtiment patrimonial",                       maxCCT:3000,rz:null,  cctExemptMrc:[]},
  {id:"paysager",     label:"Aménagement paysager / monument",                              maxCCT:3000,rz:null,  cctExemptMrc:[]},
];

// Timing rules per zone × usage
// HSF/Granit exemptions from 22h00 (per RICEMM official summary):
//   rues · aires piétonnes · entrées de bâtiment · aires d'entreposage · aménagements paysagers/monuments
//   résidentiel et périmètre de bâtiment sont aussi exemptés
//   mise en lumière/patrimoine bâti : extinction à 23h00 (règlement spécifique)
// Sherbrooke art.14.4.7: exempt: périmètre de sécurité (5m) + stationnements habitations multifamiliales
const TIMING={
  hsg:{
    residentiel:  {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les installations résidentielles sont exemptées d'extinction obligatoire."},
    general:      {curfew:"22h00",action:"Extinction obligatoire",exempt:false,
                   note:"Ou à la fermeture si celle-ci a lieu avant 22h."},
    rue:          {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les rues, chemins et voies publiques sont exemptés."},
    entree_bat:   {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les entrées de bâtiment sont explicitement exemptées."},
    entree_sh:    {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les entrées de bâtiment sont explicitement exemptées."},
    perimetre:    {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les périmètres de bâtiment (5 m) sont exemptés d'extinction obligatoire."},
    stationnement:{curfew:"22h00",action:"Extinction obligatoire",exempt:false,
                   note:"L'éclairage de stationnement est tenu d'être éteint dès 22h00 ou hors des heures d'affaires ou d'opération."},
    entreposage:  {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les aires d'entreposage sont explicitement exemptées."},
    etalage:      {curfew:"Hors opération",action:"Extinction, réduction à ≤10 lux, ou réduction de ≥75%",exempt:false,
                   note:"Ces options s'appliquent hors des heures d'affaires ou d'opération de l'établissement."},
    pompe:        {curfew:"22h00",action:"Extinction obligatoire",exempt:false,
                   note:"L'éclairage des pompes à essence est tenu d'être éteint dès 22h00 ou hors des heures d'affaires ou d'opération."},
    sport:        {curfew:"Fin activités",action:"Extinction dans les 30 min après la fin",exempt:false},
    manut:        {curfew:"Hors opération",action:"Extinction, réduction à ≤10 lux, ou réduction de ≥75%",exempt:false,
                   note:"Ces options s'appliquent hors des heures d'affaires ou d'opération de l'établissement."},
    miseenlumiere:{curfew:"23h00",action:"Extinction obligatoire",exempt:false,
                   note:"Les mises en lumière de bâtiments patrimoniaux doivent s'éteindre à 23h00 (RCI 469-18 art. 5.4)."},
    paysager:     {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les aménagements paysagers et monuments sont explicitement exemptés."},
  },
  sh:{
    // R.1200 art.14.4.7 (modifié par 1200-177)
    // Règle générale : extinction ou réduction ≥50% après 23h
    // Exemptions : périmètre de sécurité (al.1), stationnements habitations multifamiliales (al.2)
    //              entrées de bâtiment (tous types), résidentiel
    // Al.3 : si fermeture après 23h → 30 min après fermeture
    // Al.4 : terrains de sport → extinction complète 30 min après fin des activités
    residentiel:  {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les installations résidentielles sont exemptées."},
    general:      {curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    rue:          {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les rues sont exemptées."},
    entree_bat:   {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les entrées de bâtiment sont exemptées (périmètre de sécurité du bâtiment, al. 1)."},
    entree_sh:    {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les entrées de bâtiment sont exemptées (périmètre de sécurité du bâtiment, al. 1)."},
    entree_sh_mq: {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Les entrées de bâtiment sont exemptées (périmètre de sécurité du bâtiment, al. 1)."},
    perimetre:    {curfew:null,   action:"Aucune extinction obligatoire",exempt:true,
                   note:"Le périmètre de sécurité du bâtiment est exempté (art. 14.4.7, al. 1)."},
    stationnement:{curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Exception : les stationnements des habitations multifamiliales sont exemptés (al. 2). Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    entreposage:  {curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    etalage:      {curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    pompe:        {curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    sport:        {curfew:"Fin activités",action:"Extinction complète 30 min après la fin des activités",exempt:false,
                   note:"Extinction totale obligatoire — pas de simple réduction permise (art. 14.4.7, al. 4)."},
    manut:        {curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    miseenlumiere:{curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
    paysager:     {curfew:"23h00",action:"Extinction ou réduction ≥50%",exempt:false,
                   note:"Si la fermeture de l'établissement est après 23h, l'extinction ou réduction doit se faire 30 minutes après la fermeture."},
  },
};

function getTimingRule(usageId,zoneId){const zone=ZONES.find(z=>z.id===zoneId);if(!zone)return null;return(TIMING[zone.mrc]||{})[usageId]||TIMING[zone.mrc].general;}
function evalCCT(cct,usageId,zoneId,totalLm=0){
  const zone=ZONES.find(z=>z.id===zoneId),usage=USAGES.find(u=>u.id===usageId);
  if(!zone||!usage) return {status:"unknown",limit:null};
  if(usage.rz&&usage.rz!==zone.mrc) return {status:"na",msg:`Usage non disponible dans cette zone.`,limit:null};
  // CCT exempt for this usage in this zone (sport in Sherbrooke, art. 14.4.3 R.1200)
  if(usage.cctExemptMrc?.includes(zone.mrc))
    return {status:"conforme",msg:`Aucune restriction CCT pour cet usage à Sherbrooke (art. 14.4.3 R.1200 — terrains de sport non assujettis)`,limit:null,exempt:true};  // Auto-detect source < 1000 lm exception — HSF/Granit only
  // Based on calculated total lumens from the IES file
  const autoLowLumen = totalLm > 0 && totalLm < 1000 && zone.mrc==="hsg";
  if(autoLowLumen)
    return cct<=3000
      ? {status:"conforme",msg:`Flux ${Math.round(totalLm)} lm < 1 000 lm → jusqu'à 3 000 K permis (HSF/Granit, tous usages)`,limit:3000,autoLowLumen:true}
      : {status:"non_conforme",msg:`${cct} K > 3 000 K — non conforme même pour source < 1 000 lm en HSF/Granit`,limit:3000,autoLowLumen:true};
  const limit=usage.maxCCT;
  if(cct<=2200) return {status:"conforme",msg:`≤ 2 200 K — conforme pour tous usages`,limit};
  if(cct<=limit) return {status:"conforme",msg:`${cct} K — conforme pour cet usage (limite : ${limit} K)`,limit};
  return {status:"non_conforme",msg:`${cct} K > ${limit} K — non conforme pour cet usage`,limit};
}
function evalULR(ulrFrac,height,zoneId){
  const zone=ZONES.find(z=>z.id===zoneId);
  if(!zone) return {status:"unknown",limit:0.01};
  const useRelaxed=height>0&&height<zone.heightThreshold,limit=useRelaxed?0.025:0.01;
  const status=ulrFrac<=limit?"conforme":"non_conforme",pct=(ulrFrac*100).toFixed(2);
  return {status,limit,useRelaxed,
    msg:status==="conforme"
      ?`${pct}% ≤ ${(limit*100).toFixed(1)}% ${useRelaxed?`(h=${height}m < ${zone.heightThreshold}m → assouplie)`:"(limite standard)"}`
      :`${pct}% > ${(limit*100).toFixed(1)}% — NON CONFORME ${useRelaxed?"(assouplie)":"(standard)"}`};
}

// Zone 80-90° (0-10° sous l'horizon) — Sherbrooke art. 14.4.8 al. 2 : limite < 10%
function eval8090(pct8090Frac, zoneId) {
  if (ZONES.find(z=>z.id===zoneId)?.mrc !== "sh") return null; // only Sherbrooke
  const limit = 0.10;
  const status = pct8090Frac <= limit ? "conforme" : "non_conforme";
  const pct = (pct8090Frac * 100).toFixed(1);
  return { status, limit,
    msg: status === "conforme"
      ? `${pct}% ≤ 10% (zone 80–90°) — conforme (art. 14.4.8, al. 2)`
      : `${pct}% > 10% (zone 80–90°) — NON CONFORME (art. 14.4.8, al. 2)` };
}

// ─────────────────────────────────────────────────────────────────────────────
// ILLUMINANCE GRID — Point-by-point lux calculation
// Type C: E = I(θ,φ) × (H/d) / d²  where d=distance luminaire→point
// θ/φ computed in the tilted luminaire coordinate frame
// ─────────────────────────────────────────────────────────────────────────────
function calcIlluminanceGrid(ies, height, tiltDeg, rotDeg, gridW, gridH, nX, nY, lumX=0, lumY=0) {
  const isTypeC = ies.photType===1 || ies.photType===0 || !ies.photType;
  const T  = tiltDeg * Math.PI / 180, cosT = Math.cos(T), sinT = Math.sin(T);
  // Compass convention: R=0°=north(+Y), R=90°=east(+X), R=180°=south, R=270°=west
  const R  = rotDeg  * Math.PI / 180;
  const H  = Math.max(height, 0.1);
  const grid = [];
  let maxLux = 0, sumLux = 0;

  for (let j = 0; j < nY; j++) {
    const row = [];
    // j=0 = top of canvas = north = +Y world → invert j so world Y increases upward
    const dy = gridH / 2 - (j + 0.5) * (gridH / nY) - lumY;
    for (let i = 0; i < nX; i++) {
      const dx = -gridW / 2 + (i + 0.5) * (gridW / nX) - lumX;

      const d2 = dx*dx + dy*dy + H*H;
      const d  = Math.sqrt(d2);

      // Compass rotation: forward unit vector = (sin R, cos R) in (X, Y)
      // x_az = component along forward direction
      // y_az = component along rightward direction (perpendicular, clockwise from forward)
      const x_az =  dx * Math.sin(R) + dy * Math.cos(R);  // forward
      const y_az =  dx * Math.cos(R) - dy * Math.sin(R);  // rightward

      // Apply tilt T around the y_az axis (tilting in the forward-vertical plane)
      const xL =  x_az * cosT + H * sinT;
      const yL =  y_az;
      const zL =  x_az * sinT - H * cosT;

      let thetaDeg, phiDeg;
      if (isTypeC) {
        thetaDeg = Math.acos(Math.max(-1, Math.min(1, -zL / d))) * 180 / Math.PI;
        phiDeg   = ((Math.atan2(yL, xL) * 180 / Math.PI) + 360) % 360;
      } else {
        thetaDeg = Math.asin(Math.max(-1, Math.min(1, -zL / d))) * 180 / Math.PI;
        phiDeg   = Math.abs(Math.atan2(yL, xL) * 180 / Math.PI);
      }

      const cd  = getCD(ies, thetaDeg, phiDeg);
      const lux = (cd * H) / (d2 * d);
      row.push(lux);
      sumLux += lux;
      if (lux > maxLux) maxLux = lux;
    }
    grid.push(row);
  }
  return { grid, maxLux, avgLux: sumLux / (nX * nY) };
}

// ─────────────────────────────────────────────────────────────────────────────
// LUX LIMITS
// Sherbrooke art. 14.4.5: max éclairement moyen maintenu selon la voie adjacente
//   Applicable si flux total installé ≥ 35 000 lm (art. 14.4.5)
// HSF/Granit: valeurs fixes par zone (non dépendantes de la voie)
//   Sources: RCI 469-18 / RCI 2020-11
// ─────────────────────────────────────────────────────────────────────────────
const LUX_LIMITS = {
  sh: {
    // Sherbrooke — limites par classification de voie (artère / collectrice / locale)
    stationnement: { label:"Stationnement résidentiel (≥8 log.)", artere:17,  collectrice:12, locale:9  },
    etalage:       { label:"Étalage commercial",                   artere:34,  collectrice:24, locale:18 },
    entreposage:   { label:"Aire d'entreposage",                   artere:26,  collectrice:18, locale:14 },
    entree_bat:    { label:"Entrée de bâtiment sans marquise / périmètre de sécurité",
                                                                    artere:26,  collectrice:18, locale:14 },
    entree_sh:     { label:"Entrée de bâtiment sans marquise (Sherbrooke)",
                                                                    artere:26,  collectrice:18, locale:14 },
    entree_sh_mq:  { label:"Entrée sous marquise / porte cochère (Sherbrooke)",
                                                                    artere:50,  collectrice:30, locale:20 },
    manut:         { label:"Manutention / déchargement",           artere:34,  collectrice:24, locale:18 },
    pompe:         { label:"Pompe à essence",                      artere:85,  collectrice:60, locale:45 },
    sport:         { label:"Terrain de sport (réf. IES/IESNA)",    artere:200, collectrice:200,locale:200},
  },
  hsg: {
    // HSF / Granit — valeurs fixes (non dépendantes de la voie adjacente)
    // Zone 1 / Zone 2
    entree_bat:    { label:"Entrée de bâtiment",                   z1:30, z2:40 },
    // Les autres usages n'ont pas de limites en lux définies dans RCI 469-18 / 2020-11
    // (la réglementation RICEMM porte principalement sur l'orientation et la CCT)
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// DRAW HEATMAP — Canvas rendering
// ─────────────────────────────────────────────────────────────────────────────
function luxToColor(lux, maxLux, limitLux) {
  if (maxLux === 0) return 'rgba(20,24,50,0.9)';
  // Log scale: 0→limit→max
  const ref = limitLux > 0 ? limitLux : maxLux;
  const ratio = lux / ref; // 0=dark, 1=at limit, >1=over limit
  // HSL: 240° blue → 120° green → 60° yellow → 0° red
  let h, s, l;
  if (ratio <= 0) { h=240; s=60; l=10; }
  else if (ratio < 0.5) { h=220; s=70; l=15+ratio*30; }
  else if (ratio < 1.0) { h=200-ratio*120; s=75; l=35; }
  else if (ratio < 1.5) { h=60-(ratio-1)*120; s=85; l=40; }
  else { h=0; s=90; l=40; }
  return `hsl(${Math.max(0,Math.round(h))},${s}%,${l}%)`;
}

function drawHeatmap(canvas, result, gridW, gridH, nX, nY, limitLux, lumX, lumY, tiltDeg, rotDeg) {
  if (!canvas || !result) return;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.width / dpr, H = canvas.height / dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#0b0d1c"; ctx.fillRect(0, 0, W, H);

  const PAD = 32;
  const SBAR = 36; // extra right margin for color scale labels (prevents cutoff)
  const fw = W - PAD - PAD - SBAR, fh = H - PAD * 2;
  const cw = fw / nX, ch = fh / nY;

  // Draw cells
  for (let j = 0; j < nY; j++) {
    for (let i = 0; i < nX; i++) {
      ctx.fillStyle = luxToColor(result.grid[j][i], result.maxLux, limitLux);
      ctx.fillRect(PAD + i * cw, PAD + j * ch, cw + 0.5, ch + 0.5);
    }
  }

  // Grid lines — light every 5 cells
  ctx.strokeStyle = "rgba(255,255,255,0.08)"; ctx.lineWidth = 0.5;
  for (let i = 0; i <= nX; i += 5) {
    const x = PAD + i * cw;
    ctx.beginPath(); ctx.moveTo(x, PAD); ctx.lineTo(x, PAD + fh); ctx.stroke();
  }
  for (let j = 0; j <= nY; j += 5) {
    const y = PAD + j * ch;
    ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(PAD + fw, y); ctx.stroke();
  }
  ctx.strokeStyle = "rgba(255,255,255,0.2)"; ctx.lineWidth = 1;
  ctx.strokeRect(PAD, PAD, fw, fh);

  // Lux labels — always white, background pill for readability
  const STEP = 5;
  ctx.font = `${Math.max(6.5, W * 0.020)}px 'JetBrains Mono',monospace`;
  ctx.textAlign = "center";
  for (let j = 2; j < nY; j += STEP) {
    for (let i = 2; i < nX; i += STEP) {
      const lux = result.grid[j]?.[i];
      if (lux === undefined) continue;
      const px = PAD + (i + 0.5) * cw;
      const py = PAD + (j + 0.5) * ch;
      const txt = lux < 1 ? lux.toFixed(2) : lux < 10 ? lux.toFixed(1) : Math.round(lux).toString();
      const tw = ctx.measureText(txt).width + 4;
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fillRect(px - tw/2, py - 6, tw, 10);
      ctx.fillStyle = "rgba(255,255,255,0.92)"; // always white
      ctx.fillText(txt, px, py + 3);
    }
  }
  ctx.textAlign = "left";

  // Axis labels — 1 decimal place; compass convention: top=north, right=east
  ctx.fillStyle = "rgba(255,255,255,0.3)";
  ctx.font = `${Math.max(8, W * 0.026)}px 'JetBrains Mono',monospace`;
  ctx.textAlign = "center";
  ctx.fillText(`−${(gridW/2).toFixed(1)}m`, PAD/2, PAD + fh/2);
  ctx.fillText(`+${(gridW/2).toFixed(1)}m`, PAD + fw + SBAR/2, PAD + fh/2);
  ctx.fillText(`+${(gridH/2).toFixed(1)}m`, PAD + fw/2, PAD - 2);
  ctx.fillText(`−${(gridH/2).toFixed(1)}m`, PAD + fw/2, H - 2);
  ctx.fillStyle = "rgba(255,255,255,0.18)"; ctx.font = `bold ${Math.max(7,W*0.022)}px 'JetBrains Mono',monospace`;
  ctx.fillText("N", PAD + fw/2, PAD + 12);
  ctx.fillText("S", PAD + fw/2, PAD + fh - 4);
  ctx.textAlign = "left";  ctx.fillText("O", PAD + 4, PAD + fh/2 + 4);
  ctx.textAlign = "right"; ctx.fillText("E", PAD + fw - 4, PAD + fh/2 + 4);
  ctx.textAlign = "left";

  // Luminaire marker — compass-correct position (fw already excludes scale bar margin)
  const lumPx = PAD + fw * ((lumX + gridW/2) / gridW);
  const lumPy = PAD + fh * ((gridH/2 - lumY) / gridH);

  // Direction arrow (compass convention): R=0°→north(up), R=90°→east(right)
  const R = (rotDeg ?? 0) * Math.PI / 180;
  const T = (tiltDeg ?? 0) * Math.PI / 180;
  if (Math.abs(tiltDeg ?? 0) > 1) {
    const arrowLen = Math.max(20, Math.min(fw * 0.18, Math.abs(Math.tan(T)) * fh / gridH * 30));
    // Compass: forward = (sinR, cosR) in world XY → canvas: dx=sinR (rightward), dy=-cosR (upward=negative canvas Y)
    const arrowDx =  Math.sin(R) * arrowLen;
    const arrowDy = -Math.cos(R) * arrowLen;
    const ax2 = lumPx + arrowDx, ay2 = lumPy + arrowDy;
    ctx.beginPath(); ctx.moveTo(lumPx, lumPy); ctx.lineTo(ax2, ay2);
    ctx.strokeStyle = "rgba(255,200,50,0.9)"; ctx.lineWidth = 2; ctx.stroke();
    const ang = Math.atan2(ay2 - lumPy, ax2 - lumPx);
    const hLen = 7;
    ctx.beginPath();
    ctx.moveTo(ax2, ay2);
    ctx.lineTo(ax2 - hLen*Math.cos(ang-0.4), ay2 - hLen*Math.sin(ang-0.4));
    ctx.lineTo(ax2 - hLen*Math.cos(ang+0.4), ay2 - hLen*Math.sin(ang+0.4));
    ctx.closePath();
    ctx.fillStyle = "rgba(255,200,50,0.9)"; ctx.fill();
  }

  // Crosshair
  ctx.strokeStyle = "rgba(255,255,255,0.9)"; ctx.lineWidth = 1.5;
  ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(lumPx - 12, lumPy); ctx.lineTo(lumPx + 12, lumPy); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(lumPx, lumPy - 12); ctx.lineTo(lumPx, lumPy + 12); ctx.stroke();
  ctx.setLineDash([]);
  // Circle
  ctx.beginPath(); ctx.arc(lumPx, lumPy, 5, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(255,255,255,0.95)"; ctx.fill();
  ctx.strokeStyle = "#000"; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = "rgba(255,255,255,0.8)";
  ctx.font = `bold ${Math.max(7, W * 0.022)}px 'JetBrains Mono',monospace`;
  ctx.fillText("💡", lumPx + 7, lumPy - 5);

  // Color scale bar — positioned with enough room for labels
  const sbW = 9, sbH = fh, sbX = PAD + fw + 6, sbY = PAD;
  const grad = ctx.createLinearGradient(0, sbY, 0, sbY + sbH);
  grad.addColorStop(0,   "hsl(0,90%,40%)");
  grad.addColorStop(0.35,"hsl(55,85%,40%)");
  grad.addColorStop(0.65,"hsl(120,70%,30%)");
  grad.addColorStop(1,   "hsl(220,65%,18%)");
  ctx.fillStyle = grad; ctx.fillRect(sbX, sbY, sbW, sbH);
  ctx.strokeStyle = "rgba(255,255,255,0.15)"; ctx.lineWidth = 0.5;
  ctx.strokeRect(sbX, sbY, sbW, sbH);
  ctx.fillStyle = "rgba(255,255,255,0.55)";
  ctx.font = `${Math.max(7, W * 0.022)}px 'JetBrains Mono',monospace`;
  ctx.textAlign = "left";
  // Max label
  const maxTxt = result.maxLux < 10 ? result.maxLux.toFixed(1) : Math.round(result.maxLux).toString();
  ctx.fillText(maxTxt, sbX + sbW + 3, sbY + 9);
  // Zero label
  ctx.fillText("0", sbX + sbW + 3, sbY + sbH);
  // Limit marker
  if (limitLux > 0 && limitLux < result.maxLux) {
    const limY = sbY + sbH * (1 - limitLux / result.maxLux);
    ctx.strokeStyle = "rgba(255,255,80,0.9)"; ctx.lineWidth = 1.5; ctx.setLineDash([2,2]);
    ctx.beginPath(); ctx.moveTo(sbX - 2, limY); ctx.lineTo(sbX + sbW + 2, limY); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,255,80,0.9)";
    const limTxt = limitLux < 10 ? limitLux.toFixed(1) : Math.round(limitLux).toString();
    ctx.fillText(limTxt, sbX + sbW + 3, limY + 4);
  }
  ctx.textAlign = "left";
}

// ─────────────────────────────────────────────────────────────────────────────
// BEAM & FIELD ANGLES — Type B / A floodlights
// Beam angle = full angle at 50% of peak intensity
// Field angle = full angle at 10% of peak intensity
// ─────────────────────────────────────────────────────────────────────────────
function calcBeamFieldAngles(ies) {
  const { vertAngles, horizAngles, candela, numH, numV } = ies;

  // 1. Find absolute peak (across all planes)
  let maxCd = 0, peakH = 0, peakV = 0;
  for (let h = 0; h < numH; h++)
    for (let v = 0; v < numV; v++)
      if (candela[h][v] > maxCd) { maxCd = candela[h][v]; peakH = h; peakV = v; }

  const peakAlpha = vertAngles[peakV];  // elevation of peak (Type B)
  const peakBeta  = horizAngles[peakH]; // horizontal angle of peak

  // Helper: find first crossing below threshold, going from startIdx in direction step
  function findCrossing(arr, angles, startIdx, step, threshold) {
    let i = startIdx;
    while (i + step >= 0 && i + step < arr.length) {
      const ni = i + step;
      if (arr[ni] <= threshold) {
        const t = (arr[i] - threshold) / (arr[i] - arr[ni]);
        return angles[i] + t * (angles[ni] - angles[i]);
      }
      i = ni;
    }
    return angles[step > 0 ? arr.length-1 : 0];
  }

  // Helper: interpolate 1D array at a given x value
  function interp1D(arr, xArr, x) {
    x = Math.max(xArr[0], Math.min(xArr[xArr.length-1], x));
    let i = 0;
    while (i < xArr.length-2 && xArr[i+1] < x) i++;
    const t = (xArr[i+1]-xArr[i]) > 0 ? (x-xArr[i])/(xArr[i+1]-xArr[i]) : 0;
    return arr[i]*(1-t) + arr[i+1]*t;
  }

  // 2. Vertical angles in the horizontal plane of the peak
  const vProfile = candela[peakH];
  const t50 = maxCd * 0.5, t10 = maxCd * 0.1;
  const v50lo = findCrossing(vProfile, vertAngles, peakV, -1, t50);
  const v50hi = findCrossing(vProfile, vertAngles, peakV, +1, t50);
  const v10lo = findCrossing(vProfile, vertAngles, peakV, -1, t10);
  const v10hi = findCrossing(vProfile, vertAngles, peakV, +1, t10);
  const beamV  = Math.round(Math.abs(v50hi - v50lo));
  const fieldV = Math.round(Math.abs(v10hi - v10lo));

  // 3. Horizontal angles at the peak elevation
  // Build horizontal profile (candela at each beta plane, at peak elevation)
  const hProfile = candela.map(plane => interp1D(plane, vertAngles, peakAlpha));

  // Peak might be off-center; measure half-angles from peak and sum
  let hPeakIdx = 0;
  for (let h = 1; h < numH; h++) if (hProfile[h] > hProfile[hPeakIdx]) hPeakIdx = h;

  const h50lo = findCrossing(hProfile, horizAngles, hPeakIdx, -1, maxCd * 0.5);
  const h50hi = findCrossing(hProfile, horizAngles, hPeakIdx, +1, maxCd * 0.5);
  const h10lo = findCrossing(hProfile, horizAngles, hPeakIdx, -1, maxCd * 0.1);
  const h10hi = findCrossing(hProfile, horizAngles, hPeakIdx, +1, maxCd * 0.1);

  // With bilateral symmetry (data 0-90°), half-angles are:
  // - from peak toward beta=0: already measured as h50lo going left
  // - from peak toward beta=90+: h50hi going right
  // For a symmetric floodlight (peak near beta=0): h50lo≈0, h50hi gives the half-angle
  // Full beam angle = (hPeakBeta - h50lo) + (h50hi - hPeakBeta) = h50hi - h50lo (in data)
  //   then × 2 for bilateral (the distribution mirrors from beta=-X to +X)
  // Special case: if peak is at beta=0 (h50lo=0), beamH = 2 × h50hi
  const halfBeamH  = hPeakIdx === 0
    ? h50hi                      // peak at beta=0: half-angle is h50hi
    : (h50hi - h50lo) / 2 + horizAngles[hPeakIdx] - horizAngles[0]; // offset peak
  const halfFieldH = hPeakIdx === 0
    ? h10hi
    : (h10hi - h10lo) / 2 + horizAngles[hPeakIdx] - horizAngles[0];

  const beamH  = Math.round(halfBeamH * 2);
  const fieldH = Math.round(halfFieldH * 2);

  return {
    beamV, fieldV, beamH, fieldH,
    peakAlpha: peakAlpha.toFixed(1),
    peakBeta:  peakBeta.toFixed(1),
    maxCd:     Math.round(maxCd),
  };
}


function drawPolar(canvas,ies,tiltDeg,ulrFrac,limit){
  if(!canvas||!ies)return;
  const ctx=canvas.getContext("2d"),dpr=window.devicePixelRatio||1;
  const W=canvas.width/dpr,H=canvas.height/dpr,cx=W/2,cy=H/2,R=Math.min(W,H)*0.38;
  const maxCD=ies.maxCD||1;
  ctx.setTransform(dpr,0,0,dpr,0,0); ctx.clearRect(0,0,W,H);
  const bg=ctx.createRadialGradient(cx,cy,0,cx,cy,R*1.5);
  bg.addColorStop(0,"rgba(18,21,42,0.98)"); bg.addColorStop(1,"rgba(6,7,14,0.98)");
  ctx.fillStyle=bg; ctx.fillRect(0,0,W,H);

  // Grid circles
  for(let s=1;s<=4;s++){
    const r=(s/4)*R;
    ctx.beginPath(); ctx.arc(cx,cy,r,0,Math.PI*2);
    ctx.strokeStyle="rgba(255,255,255,0.06)"; ctx.lineWidth=1; ctx.stroke();
    ctx.fillStyle="rgba(255,255,255,0.22)";
    ctx.font=`${Math.max(9,R*0.057)}px 'JetBrains Mono',monospace`;
    ctx.fillText(`${Math.round(maxCD*s/4)}cd`,cx+r+3,cy-3);
  }
  // Spokes
  for(let deg=0;deg<360;deg+=30){
    const rad=(deg-90)*Math.PI/180;
    ctx.beginPath(); ctx.moveTo(cx,cy); ctx.lineTo(cx+R*Math.cos(rad),cy+R*Math.sin(rad));
    ctx.strokeStyle="rgba(255,255,255,0.05)"; ctx.lineWidth=1; ctx.stroke();
  }
  // Angle labels — Type C: 0°=nadir → 180°=zénith; Type B: -90°=bas → +90°=haut
  const isTypeC = (ies.photType===1 || ies.photType===0 || !ies.photType);
  ctx.fillStyle="rgba(255,255,255,0.25)"; ctx.textAlign="center";
  ctx.font=`${Math.max(8,R*0.053)}px 'JetBrains Mono',monospace`;
  [0,30,60,90,120,150,180].forEach(deg=>{
    const rad=(deg+90)*Math.PI/180;
    const lbl = isTypeC ? `${deg}°` : `${deg-90>0?"+":""}${deg-90}°`;
    ctx.fillText(lbl,cx+(R+14)*Math.cos(rad),cy+(R+14)*Math.sin(rad));
  });
  ctx.textAlign="left";

  // Photometric curve — Type C: theta 0-180° from nadir; Type B: alpha -90-+90° from horizontal
  // Type B canvas mapping: alpha=-90°→bottom(90°), alpha=0°→sides, alpha=+90°→top(270°)
  // With tilt T: world elevation = alpha+T; side=1 → dRad=(180+alpha+T)°; side=-1 → dRad=-(alpha+T)°
  const STEPS=540,curve=[];
  if (isTypeC) {
    const getPoint=(tDeg,side,hAng=0)=>{
      const cd=getCD(ies,tDeg,hAng),r=maxCD>0?(cd/maxCD)*R:0;
      const dR=(90+tiltDeg+side*tDeg)*Math.PI/180;
      return {x:cx+r*Math.cos(dR),y:cy+r*Math.sin(dR)};
    };
    for(let i=0;i<=STEPS;i++) curve.push(getPoint((i/STEPS)*180,1,0));
    for(let i=0;i<=STEPS;i++) curve.push(getPoint(180-(i/STEPS)*180,-1,180));
  } else {
    // Type B floodlight: single directional lobe (forward beam, beta=0° plane only)
    // No mirror — a floodlight emits in one direction, not two opposite ones
    const getPointB=(alphaDeg)=>{
      const cd=getCD(ies,alphaDeg,0),r=maxCD>0?(cd/maxCD)*R:0;
      const dR=(180+alphaDeg+tiltDeg)*Math.PI/180;
      return {x:cx+r*Math.cos(dR),y:cy+r*Math.sin(dR)};
    };
    // Sweep alpha from -90° (nadir) to +90° (zenith) — curve closes naturally at center when r→0
    for(let i=0;i<=STEPS;i++) curve.push(getPointB(-90+(i/STEPS)*180));
  }

  const isOk=ulrFrac!==null&&ulrFrac<=(limit||0.01);
  const isNok=ulrFrac!==null&&ulrFrac>(limit||0.01);
  const aFill=isOk?"rgba(34,197,94,0.17)":isNok?"rgba(239,68,68,0.19)":"rgba(45,190,180,0.15)";
  const aStroke=isOk?"rgba(34,197,94,0.9)":isNok?"rgba(239,68,68,0.9)":"rgba(45,190,180,0.85)";

  ctx.save(); ctx.beginPath(); ctx.rect(0,cy,W,H-cy); ctx.clip();
  ctx.beginPath(); curve.forEach(({x,y},i)=>i===0?ctx.moveTo(x,y):ctx.lineTo(x,y));
  ctx.closePath(); ctx.fillStyle="rgba(255,159,28,0.09)"; ctx.fill();
  ctx.strokeStyle="#ff9f1c"; ctx.lineWidth=2; ctx.stroke(); ctx.restore();

  ctx.save(); ctx.beginPath(); ctx.rect(0,0,W,cy); ctx.clip();
  ctx.beginPath(); curve.forEach(({x,y},i)=>i===0?ctx.moveTo(x,y):ctx.lineTo(x,y));
  ctx.closePath(); ctx.fillStyle=aFill; ctx.fill();
  ctx.strokeStyle=aStroke; ctx.lineWidth=2.5; ctx.stroke(); ctx.restore();

  // ── FIXED horizontal line
  ctx.save(); ctx.setLineDash([5,5]);
  ctx.beginPath(); ctx.moveTo(8,cy); ctx.lineTo(W-8,cy);
  ctx.strokeStyle="rgba(130,180,255,0.5)"; ctx.lineWidth=1.5; ctx.stroke(); ctx.restore();
  ctx.fillStyle="rgba(130,180,255,0.5)"; ctx.textAlign="center";
  ctx.font=`bold ${Math.max(9,R*0.055)}px 'JetBrains Mono',monospace`;
  ctx.fillText("◀ HORIZONTALE ▶",cx,cy-5); ctx.textAlign="left";

  // ── FIXED nadir (always pointing down) and zenith (always up)
  // nadir = bottom (π/2 rad in canvas = pointing down), zenith = top (-π/2)
  ctx.save(); ctx.setLineDash([3,4]);
  ctx.beginPath();
  ctx.moveTo(cx,cy-(R+8)); ctx.lineTo(cx,cy+(R+8));
  ctx.strokeStyle="rgba(255,255,255,0.12)"; ctx.lineWidth=1; ctx.stroke(); ctx.restore();
  ctx.fillStyle="rgba(255,255,255,0.30)";
  ctx.font=`${Math.max(8,R*0.050)}px 'JetBrains Mono',monospace`;
  ctx.textAlign="center";
  ctx.fillText("NADIR",cx,cy+(R+20));
  ctx.fillText("ZÉNITH",cx,cy-(R+12));
  ctx.textAlign="left";

  // ── Tilt arc indicator
  // Type C: reference = nadir (90° in canvas, straight down); tilted axis at (90+tilt)°
  // Type B: reference = horizontal aim (180° in canvas, left); tilted aim at (180+tilt)°
  if(Math.abs(tiltDeg)>0.5){
    const arcR=R*0.20;
    const refRad  = isTypeC ? Math.PI/2        : Math.PI;        // nadir or horizontal
    const aimRad  = isTypeC
      ? (90+tiltDeg)*Math.PI/180
      : (180+tiltDeg)*Math.PI/180;
    const startRad=Math.min(refRad,aimRad), endRad=Math.max(refRad,aimRad);
    ctx.save(); ctx.beginPath();
    ctx.arc(cx,cy,arcR,startRad,endRad);
    ctx.strokeStyle="rgba(255,170,40,0.65)"; ctx.lineWidth=1.5; ctx.stroke();
    const midRad=(refRad+aimRad)/2;
    ctx.fillStyle="rgba(255,170,40,0.9)"; ctx.textAlign="center";
    ctx.font=`bold ${Math.max(9,R*0.060)}px 'JetBrains Mono',monospace`;
    ctx.fillText(`${tiltDeg>0?"+":""}${tiltDeg}°`,cx+(arcR+14)*Math.cos(midRad),cy+(arcR+14)*Math.sin(midRad));
    ctx.textAlign="left"; ctx.restore();
    // Tilted axis dashed line
    const tRad=aimRad;
    ctx.save(); ctx.setLineDash([2,4]);
    ctx.beginPath();
    ctx.moveTo(cx+(R+4)*Math.cos(tRad-Math.PI),cy+(R+4)*Math.sin(tRad-Math.PI));
    ctx.lineTo(cx+(R+4)*Math.cos(tRad),cy+(R+4)*Math.sin(tRad));
    ctx.strokeStyle="rgba(255,170,40,0.30)"; ctx.lineWidth=1; ctx.stroke(); ctx.restore();
  }

  // ── Luminaire symbol
  // Type C: tilt=0 → horizontal body, beam down → rotate by tiltDeg
  // Type B: tilt=0 → aimed horizontal (left in diagram) → rotate by (tiltDeg+90)°
  //   so the housing body is vertical and the emission cone points left (horizontal)
  const symRotation = isTypeC ? tiltDeg : (tiltDeg+90);
  ctx.save(); ctx.translate(cx,cy); ctx.rotate(symRotation*Math.PI/180);
  const bw=Math.max(12,R*0.09),bh=Math.max(4,R*0.035);
  ctx.fillStyle="#cbd5e1"; ctx.strokeStyle="#94a3b8"; ctx.lineWidth=1;
  ctx.fillRect(-bw/2,-bh/2,bw,bh); ctx.strokeRect(-bw/2,-bh/2,bw,bh);
  ctx.beginPath(); ctx.moveTo(-bw*0.4,bh/2); ctx.lineTo(-bw*0.7,bh*2.5);
  ctx.lineTo(bw*0.7,bh*2.5); ctx.lineTo(bw*0.4,bh/2); ctx.closePath();
  ctx.fillStyle="rgba(255,200,80,0.12)"; ctx.fill(); ctx.restore();
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
const cctToRGB=k=>k<=1800?"#ff7700":k<=2200?"#ffaa22":k<=2700?"#ffc85a":k<=3000?"#ffd980":k<=3500?"#ffe9aa":k<=4000?"#fff4d0":k<=5000?"#fff9ee":"#e8f0ff";
// 2000K removed
const CCT_PRESETS=[
  {k:1800,lbl:"1800K",note:"PC-Ambre"},
  {k:2200,lbl:"2200K",note:"Standard"},
  {k:2700,lbl:"2700K",note:"Blanc chaud"},
  {k:3000,lbl:"3000K",note:"Blanc doux"},
  {k:4000,lbl:"4000K",note:"Neutre"},
  {k:5000,lbl:"5000K",note:"Froid"},
  {k:6500,lbl:"6500K",note:"Jour"},
];

const SS={
  conforme:    {bg:"rgba(34,197,94,0.18)", bd:"rgba(34,197,94,0.55)", tx:"#4ade80",ico:"✓",lbl:"CONFORME"},
  exception:   {bg:"rgba(251,191,36,0.18)",bd:"rgba(251,191,36,0.55)",tx:"#fbbf24",ico:"◎",lbl:"EXCEPTION"},
  non_conforme:{bg:"rgba(239,68,68,0.18)", bd:"rgba(239,68,68,0.55)", tx:"#f87171",ico:"✕",lbl:"NON CONFORME"},
  na:          {bg:"rgba(100,116,139,0.12)",bd:"rgba(100,116,139,0.35)",tx:"#94a3b8",ico:"—",lbl:"N/A"},
  unknown:     {bg:"rgba(100,116,139,0.10)",bd:"rgba(100,116,139,0.28)",tx:"#64748b",ico:"?",lbl:"—"},
};
function Chip({status}){const s=SS[status]||SS.unknown;return(
  <span style={{display:"inline-flex",alignItems:"center",gap:5,padding:"4px 12px",
    borderRadius:99,background:s.bg,border:`1.5px solid ${s.bd}`,color:s.tx,
    fontSize:11,fontWeight:800,letterSpacing:".08em",flexShrink:0,
    boxShadow:`0 0 8px ${s.bd}`}}>
    <span style={{fontSize:12}}>{s.ico}</span>{s.lbl}
  </span>
);}

const BUG_COLS=["#4ade80","#a3e635","#fbbf24","#fb923c","#f87171","#ef4444"];
function BugInline({letter,value,desc}){
  const c=typeof value==="number"?(BUG_COLS[value]||"#64748b"):"#475569";
  return(
    <div style={{display:"flex",alignItems:"center",gap:6,padding:"5px 8px",background:"rgba(255,255,255,0.025)",borderRadius:6}}>
      <div style={{display:"flex",alignItems:"center",gap:5,minWidth:52}}>
        <span style={{fontFamily:"'Syne',sans-serif",fontSize:13,fontWeight:800,color:"#64748b",letterSpacing:".05em"}}>{letter}</span>
        <div style={{width:26,height:26,borderRadius:6,display:"flex",alignItems:"center",justifyContent:"center",
          fontFamily:"'Syne',sans-serif",fontSize:16,fontWeight:800,color:c,background:`${c}18`,border:`1px solid ${c}40`}}>
          {typeof value==="number"?value:"—"}
        </div>
      </div>
      <div style={{flex:1}}>
        <div style={{fontSize:11,color:"#94a3b8",fontWeight:600}}>{desc.label}</div>
        <div style={{fontSize:9,color:"#64748b",marginTop:1}}>{desc.zones}</div>
      </div>
    </div>
  );
}

const SAMPLE_IES=`IESNA:LM-63-2002
[TEST] LM-79-19-XXXX
[TESTLAB] Laboratoire Photométrique Demo
[TESTDATE] 2024-03-15
[MANUFAC] RICEMM Demo Lighting Co.
[LUMCAT] RD-STR-2200-100
[LUMINAIRE] Luminaire de rue à DEL — Série StreetPro
[LAMP] DEL intégrée 2200K, 100W, Ra>80
[LAMPCAT] DEL-2200-100W-IP66
[DRIVER] Pilote électronique dimmable 0-10V
[DRIVERCAT] DR-100-UNV-DIM
[CCT] 2200
[CRI] 82
[ISSUE] A
[OTHER] IP66 · IK10 · -40°C à +50°C
TILT=NONE
1 -1 1 37 1 1 1 0 0 0
1.0 1.0 100.0
0 5 10 15 20 25 30 35 40 45 50 55 60 65 70 75 80 85 90 95 100 105 110 115 120 125 130 135 140 145 150 155 160 165 170 175 180
0
8500 8600 8650 8500 8100 7500 6800 6000 5100 4200 3300 2500 1800 1300 900 600 350 160 30 8 3 2 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0
`;

// ─────────────────────────────────────────────────────────────────────────────
// MAIN APP
// ─────────────────────────────────────────────────────────────────────────────
export default function IESCompliance(){
  const [ies,setIes]=useState(null);
  const [filename,setFilename]=useState("");
  const [error,setError]=useState("");
  const [isDrag,setIsDrag]=useState(false);
  const [tilt,setTilt]=useState(0);
  const [height,setHeight]=useState(0);
  const [cct,setCct]=useState(2200);
  const [cctStr,setCctStr]=useState("2200");
  const [zone,setZone]=useState("z1");
  const [usage,setUsage]=useState("residentiel");
  const canvasRef=useRef(null);
  const heatmapRef=useRef(null);

  // Simulation state
  const [simOn,  setSimOn]   = useState(false);
  const [simW,   setSimW]    = useState(20);
  const [simH,   setSimH]    = useState(20);
  const [roadCls,setRoadCls] = useState("collectrice");
  const [simLumX,setSimLumX] = useState(0);
  const [simLumY,setSimLumY] = useState(0);
  const [simRotation,setSimRotation] = useState(0); // azimuthal rotation (deg)

  const loadIES=useCallback((text,name)=>{
    const r=parseIES(text);
    if(r.error){setError(r.error);setIes(null);}
    else{setError("");setIes(r);setFilename(name);if(r.detectedCCT){setCct(r.detectedCCT);setCctStr(String(r.detectedCCT));}}
  },[]);

  useEffect(()=>{loadIES(SAMPLE_IES,"demo-streetlight.ies");},[loadIES]);

  const handleFile=useCallback(file=>{
    if(!file)return;
    const rd=new FileReader(); rd.onload=e=>loadIES(e.target.result,file.name); rd.readAsText(file);
  },[loadIES]);

  const commitCct=()=>{const v=parseInt(cctStr,10);if(!isNaN(v)&&v>0)setCct(v);else setCctStr(String(cct));};

  const ulrData  =useMemo(()=>ies?calcULR(ies,tilt):null,[ies,tilt]);
  const calcLm    = useMemo(()=>ies?calcTotalLumens(ies):0,[ies]);
  // Prefer the manufacturer-declared value ([_TOTALLUMINAIRELUMENS]) when available
  const totalLm   = ies?.declaredLm ?? calcLm;
  const lmSource  = ies?.declaredLm ? "déclaré (IES)" : "calculé";
  const isTypeC  = !ies || ies.photType===1 || ies.photType===0 || !ies.photType;
  const photClass = useMemo(()=>ies?calcPhotometricClass(ies):null,[ies]);
  const beamAngles= useMemo(()=>ies&&!isTypeC?calcBeamFieldAngles(ies):null,[ies,isTypeC]);

  const curZone =ZONES.find(z=>z.id===zone)||ZONES[0];
  const ulrLimit=height>0&&height<curZone.heightThreshold?0.025:0.01;
  const ulrEval =ulrData?evalULR(ulrData.ulr,height,zone):null;
  const zone8090Eval=ulrData?eval8090((ulrData.lm8090??0)/Math.max(ulrData.total,1),zone):null;
  const cctEval =evalCCT(cct,usage,zone,totalLm);
  const timing  =getTimingRule(usage,zone);

  const globalStatus=
    !ulrEval||!cctEval||cctEval.status==="unknown"?"unknown"
    :(ulrEval.status==="non_conforme"||cctEval.status==="non_conforme"||(zone8090Eval?.status==="non_conforme"))?"non_conforme"
    :(ulrEval.status==="conforme"&&cctEval.status==="conforme"&&(!zone8090Eval||zone8090Eval.status==="conforme"))?"conforme"
    :"unknown";
  const gs=SS[globalStatus]||SS.unknown;

  const redraw=useCallback(()=>{
    const c=canvasRef.current; if(!c||!ies)return;
    const dpr=window.devicePixelRatio||1;
    // Limit polar height to 72% of its width for compactness
    const w=c.parentElement.clientWidth, h=Math.round(w*0.72);
    c.width=w*dpr; c.height=h*dpr; c.style.width=`${w}px`; c.style.height=`${h}px`;
    drawPolar(c,ies,tilt,ulrData?.ulr??null,ulrLimit);
  },[ies,tilt,ulrData,ulrLimit]);

  useEffect(()=>{redraw();},[redraw]);

  useEffect(()=>{
    if(!canvasRef.current)return;
    const ro=new ResizeObserver(()=>redraw());
    ro.observe(canvasRef.current.parentElement); return()=>ro.disconnect();
  },[redraw]);

  const ulrPct  =ulrData?(ulrData.ulr*100).toFixed(2):"—";
  const aboveLm =ulrData?Math.round(ulrData.above):0;
  const belowLm =ulrData?Math.round(ulrData.total-ulrData.above):0;
  const lm8090  =ulrData?Math.round(ulrData.lm8090??0):0;
  const pct8090 =ulrData&&ulrData.total>0?((ulrData.lm8090??0)/ulrData.total*100).toFixed(1):"—";
  const efficacy=ies&&ies.watts>0&&totalLm>0?(totalLm/ies.watts).toFixed(1):"—";
  const photStr =ies?(ies.photType===1?"Type C":ies.photType===2?"Type B":"Type A"):"—";
  const avUsages=USAGES.filter(u=>!u.rz||u.rz===curZone.mrc);

  // Simulation grid (50×50 points, only when simOn)
  const NX = 50, NY = 50;
  const simResult = useMemo(() => {
    if (!simOn || !ies || height <= 0) return null;
    return calcIlluminanceGrid(ies, height, tilt, simRotation, simW, simH, NX, NY, simLumX, simLumY);
  }, [simOn, ies, height, tilt, simRotation, simW, simH, simLumX, simLumY]);

  const luxEntry = curZone.mrc === "sh"
    ? (LUX_LIMITS.sh[usage] ?? null)
    : (LUX_LIMITS.hsg[usage] ?? null);
  const luxIsRoadBased = curZone.mrc === "sh" && luxEntry != null;
  const limitLux = luxEntry
    ? (luxIsRoadBased
        ? (luxEntry[roadCls] ?? 0)
        : (zone === "z1" ? luxEntry.z1 : zone === "z2" ? luxEntry.z2 : luxEntry.z1) ?? 0)
    : 0;
  const avgLux   = simResult ? simResult.avgLux : 0;
  const maxLux   = simResult ? simResult.maxLux : 0;
  const luxStatus = limitLux > 0 && simResult ? (avgLux <= limitLux ? "conforme" : "non_conforme") : null;

  // Canvas click → move luminaire position
  const handleHeatmapClick = useCallback((e) => {
    const canvas = heatmapRef.current; if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const PAD = 32;
    const fw = rect.width  - PAD * 2;
    const fh = rect.height - PAD * 2;
    const px = e.clientX - rect.left - PAD;
    const py = e.clientY - rect.top  - PAD;
    if (px < 0 || px > fw || py < 0 || py > fh) return;
    const newX = (px / fw) * simW - simW / 2;
    const newY = simH / 2 - (py / fh) * simH;  // canvas top = north = +Y
    setSimLumX(Math.round(newX * 10) / 10);
    setSimLumY(Math.round(newY * 10) / 10);
  }, [simW, simH]);

  // Draw heatmap
  useEffect(() => {
    if (!heatmapRef.current || !simResult) return;
    const canvas = heatmapRef.current;
    const dpr = window.devicePixelRatio || 1;
    const size = canvas.parentElement.clientWidth;
    const h = Math.round(size * (simH / simW));
    canvas.width = size * dpr; canvas.height = h * dpr;
    canvas.style.width = `${size}px`; canvas.style.height = `${h}px`;
    drawHeatmap(canvas, simResult, simW, simH, NX, NY, limitLux, simLumX, simLumY, tilt, simRotation);
  }, [simResult, simW, simH, limitLux, simLumX, simLumY, tilt, simRotation]);

  const mFill=Math.min(100,((ulrData?.ulr||0)/0.05)*100);
  const m1=20,m25=50; // % positions for 1% and 2.5% markers on 0-5% scale

  const bugDesc={
    B:{label:"Lumière arrière (Backlight)",zones:"Arrière · 90–180° vert., 90–270° azimut"},
    U:{label:"Lumière vers le ciel (Uplight)",zones:"Au-dessus de l'horizontale · >90° vertical (0° = nadir)"},
    G:{label:"Éblouissement (Glare)",zones:"Zone 60–90° verticale · Près de l'horizon"},
  };

  return(<>
    <style>{`
      @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700&family=Syne:wght@600;700;800&display=swap');
      *,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
      body{background:#070810;}
      .app{font-family:'JetBrains Mono',monospace;background:#070810;color:#e2e8f0;min-height:100vh;}

      /* HEADER */
      .hd{background:linear-gradient(135deg,#0c0e20,#0f1228);border-bottom:1px solid rgba(255,159,28,0.09);padding:13px 22px;display:flex;align-items:center;gap:13px;}
      .hd-logo{width:38px;height:38px;border-radius:9px;flex-shrink:0;background:radial-gradient(circle at 55% 35%,#161d56,#070818);border:1px solid rgba(255,255,255,0.07);display:flex;align-items:center;justify-content:center;font-size:20px;box-shadow:0 0 16px rgba(70,100,255,0.1);}
      .hd-t h1{font-family:'Syne',sans-serif;font-size:16px;font-weight:800;letter-spacing:.04em;color:#f8fafc;}
      .hd-t p{font-size:10px;color:#475569;letter-spacing:.06em;text-transform:uppercase;margin-top:2px;}
      .hd-r{margin-left:auto;display:flex;gap:6px;align-items:center;}
      .badge{padding:3px 9px;border-radius:4px;font-size:10px;font-weight:700;border:1px solid rgba(100,150,255,0.18);color:rgba(110,155,255,0.65);letter-spacing:.06em;text-transform:uppercase;}

      /* UPLOAD */
      .upl{border:1.5px dashed rgba(255,255,255,0.09);border-radius:9px;padding:11px 15px;display:flex;align-items:center;gap:11px;cursor:pointer;transition:all .2s;background:rgba(255,255,255,0.01);position:relative;margin:13px 20px 0;}
      .upl.drag{border-color:rgba(255,159,28,0.32);background:rgba(255,159,28,0.03);}
      .upl input{position:absolute;inset:0;opacity:0;cursor:pointer;width:100%;height:100%;}
      .upl-i{font-size:19px;flex-shrink:0;}
      .upl-t strong{display:block;font-size:12px;color:#cbd5e1;}
      .upl-t span{font-size:10px;color:#64748b;}
      .upl-fn{font-size:11px;color:rgba(255,159,28,0.75);padding:3px 8px;background:rgba(255,159,28,0.06);border-radius:4px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .err{margin:8px 20px 0;padding:7px 12px;background:rgba(239,68,68,0.07);border:1px solid rgba(239,68,68,0.22);border-radius:5px;color:#f87171;font-size:11px;}

      /* BANNER — used inside top-left, no outer margin */
      .banner{padding:13px 18px;border-radius:9px;display:flex;align-items:center;gap:13px;transition:all .4s;}
      .bn-i{font-size:28px;flex-shrink:0;}
      .bn-t{font-family:'Syne',sans-serif;font-size:16px;font-weight:800;}
      .bn-s{font-size:10px;margin-top:2px;opacity:.7;letter-spacing:.04em;}
      .bn-r{margin-left:auto;font-size:9px;opacity:.4;text-align:right;line-height:1.7;}

      /* ── PAGE LAYOUT ── */
      .wrap{padding:14px 20px;display:flex;flex-direction:column;gap:12px;}

      /* TOP ROW: banner+strip (left) | params (right) — 50/50 */
      .top-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:start;}
      .top-left{display:flex;flex-direction:column;gap:10px;min-width:0;}
      @media(max-width:900px){.top-row{grid-template-columns:1fr;}}

      /* MID ROW: flux+polar (left) | CCT+timing (right) — 50/50 */
      .mid-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:start;}
      @media(max-width:900px){.mid-row{grid-template-columns:1fr;}}
      .mid-left{display:flex;flex-direction:column;gap:12px;min-width:0;}
      .mid-right{display:flex;flex-direction:column;gap:12px;min-width:0;}

      /* BOT ROW: identification left | photometric right */
      .bot-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:start;}
      @media(max-width:760px){.bot-row{grid-template-columns:1fr;}}

      /* POLAR */
      .pc{background:linear-gradient(135deg,#0b0d1c,#090b16);border:1px solid rgba(255,255,255,0.05);border-radius:10px;overflow:hidden;}
      .pt{padding:11px 15px 0;font-family:'Syne',sans-serif;font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:#64748b;}
      .pw{width:100%;}
      .pw canvas{display:block;}

      /* CARDS */
      .card{background:linear-gradient(135deg,#0b0d1c,#090b16);border:1px solid rgba(255,255,255,0.05);border-radius:9px;padding:14px;}
      .cl{font-size:10px;letter-spacing:.09em;text-transform:uppercase;color:#64748b;margin-bottom:9px;font-weight:700;}
      .ck{font-size:11px;font-weight:700;color:#94a3b8;}
      .cv{font-family:'Syne',sans-serif;font-size:22px;font-weight:800;color:#f8fafc;}
      .cm{font-size:10px;color:#94a3b8;margin-top:3px;line-height:1.5;}
      .div-line{border-bottom:1px solid rgba(255,255,255,0.05);margin:10px 0;}

      /* ULR METER */
      .mw{margin-top:8px;}
      .mt{height:7px;background:rgba(255,255,255,0.07);border-radius:99px;position:relative;overflow:visible;}
      .mf{height:100%;border-radius:99px;transition:width .4s ease,background .4s;}
      .mm{position:absolute;top:-4px;width:2px;height:15px;border-radius:2px;transform:translateX(-50%);}
      .mlw{display:flex;margin-top:14px;font-size:9px;color:#475569;position:relative;height:12px;}
      .mlp{position:absolute;transform:translateX(-50%);}

      /* CCT PRESETS */
      .cct-pre{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:9px;}
      .cpb{display:flex;flex-direction:column;align-items:center;gap:2px;padding:5px 7px;border-radius:5px;cursor:pointer;border:1.5px solid rgba(255,255,255,0.07);background:rgba(255,255,255,0.025);transition:all .14s;min-width:46px;}
      .cpb:hover{border-color:rgba(255,255,255,0.2);background:rgba(255,255,255,0.05);}
      .cpb.ac{border-color:rgba(255,255,255,0.38);background:rgba(255,255,255,0.07);}
      .cd{width:16px;height:16px;border-radius:50%;}
      .ck2{font-size:9px;color:#64748b;}
      .cmr{display:flex;align-items:center;gap:8px;margin-top:6px;}
      .csw{width:26px;height:26px;border-radius:50%;border:2px solid rgba(255,255,255,0.09);flex-shrink:0;transition:background .25s;}
      .ci{flex:1;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);color:#e2e8f0;padding:6px 9px;border-radius:5px;font-family:'JetBrains Mono',monospace;font-size:13px;font-weight:700;}
      .ci:focus{outline:none;border-color:rgba(255,159,28,0.38);}
      .cu{font-size:12px;color:#64748b;flex-shrink:0;}
      .csbar{height:7px;border-radius:99px;margin-top:9px;background:linear-gradient(to right,#ff7700,#ffaa22,#ffd980,#fff4d0,#e8f0ff);position:relative;}
      .cst{position:absolute;top:10px;transform:translateX(-50%);font-size:9px;color:#475569;white-space:nowrap;}
      .crl{margin-top:18px;display:flex;flex-direction:column;gap:4px;}
      .cr{display:flex;align-items:flex-start;gap:6px;font-size:10px;}
      .crd{width:3px;height:12px;border-radius:2px;margin-top:2px;flex-shrink:0;}

      /* PARAMS */
      .pr{display:flex;flex-direction:column;gap:4px;margin-bottom:10px;}
      .pr:last-child{margin-bottom:0;}
      .pl{font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:#64748b;}
      .ps{background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);color:#e2e8f0;padding:7px 10px;border-radius:5px;font-family:'JetBrains Mono',monospace;font-size:11px;width:100%;cursor:pointer;}
      .ps:focus{outline:none;border-color:rgba(255,159,28,0.3);}
      .pi{background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);color:#e2e8f0;padding:7px 10px;border-radius:5px;font-family:'JetBrains Mono',monospace;font-size:12px;font-weight:700;width:100%;}
      .pi:focus{outline:none;border-color:rgba(255,159,28,0.3);}

      /* TILT SLIDER */
      input[type=range].sl{width:100%;-webkit-appearance:none;appearance:none;height:4px;background:rgba(255,255,255,0.08);border-radius:99px;outline:none;cursor:pointer;}
      input[type=range].sl::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;border-radius:50%;background:#ff9f1c;box-shadow:0 0 6px rgba(255,159,28,0.45);cursor:pointer;border:2px solid #070810;}
      .th{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:7px;}
      .tv{font-family:'Syne',sans-serif;font-size:20px;font-weight:700;color:#ff9f1c;}
      .ss{display:flex;justify-content:space-between;font-size:9px;color:#475569;margin-top:4px;}

      /* CUTOFF BADGE */
      .cutoff-badge{display:inline-block;padding:3px 10px;border-radius:5px;font-size:11px;font-weight:700;letter-spacing:.05em;}

      /* TIMING */
      .tbox{padding:10px 12px;border-radius:6px;margin-top:1px;}
      .th2{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;margin-bottom:5px;}
      .ta{font-size:12px;font-weight:600;margin-bottom:3px;}
      .tn{font-size:10px;color:#94a3b8;line-height:1.5;}
      .tcf{font-family:'Syne',sans-serif;font-size:22px;font-weight:800;margin-right:8px;}

      /* SPECS / META */
      .spr{display:flex;justify-content:space-between;align-items:baseline;padding:5px 0;border-bottom:1px solid rgba(255,255,255,0.04);font-size:11px;gap:8px;}
      .spr:last-child{border-bottom:none;}
      .spk{color:#64748b;white-space:nowrap;flex-shrink:0;} .spv{color:#94a3b8;font-weight:500;text-align:right;word-break:break-word;}
      .meta-full{font-size:11px;color:#94a3b8;padding:5px 0;border-bottom:1px solid rgba(255,255,255,0.04);line-height:1.5;}
      .meta-full:last-child{border-bottom:none;}
      .meta-label{font-size:9px;text-transform:uppercase;letter-spacing:.07em;color:#475569;margin-bottom:1px;}

      /* REG NOTE */
      .rn{padding:10px 12px;background:rgba(60,90,255,0.025);border-left:2px solid rgba(60,90,255,0.15);border-radius:0 5px 5px 0;font-size:10px;color:#64748b;line-height:1.7;}
      .rn strong{color:#94a3b8;}
    `}</style>

    <div className="app">

      {/* HEADER */}
      <div className="hd">
        <div className="hd-logo">🌌</div>
        <div className="hd-t">
          <h1>Luminaire — Conformité RICEMM</h1>
          <p>Réserve internationale de ciel étoilé du Mont-Mégantic · MRC du Haut-Saint-François / MRC du Granit / Sherbrooke</p>
        </div>
        <div className="hd-r"></div>
      </div>

      {/* UPLOAD */}
      <div className={`upl ${isDrag?"drag":""}`}
        onDrop={e=>{e.preventDefault();setIsDrag(false);handleFile(e.dataTransfer.files[0]);}}
        onDragOver={e=>{e.preventDefault();setIsDrag(true);}}
        onDragLeave={()=>setIsDrag(false)}>
        <input type="file" accept=".ies" onChange={e=>handleFile(e.target.files[0])}/>
        <div className="upl-i">📄</div>
        <div className="upl-t">
          <strong>Glisser-déposer un fichier IES ou cliquer pour sélectionner</strong>
        </div>
        {filename&&<div className="upl-fn">{filename}</div>}
      </div>
      {error&&<div className="err">⚠ {error}</div>}

      {/* ══════════════════════════════════════════════════
          PAGE BODY
      ══════════════════════════════════════════════════ */}
      <div className="wrap">

        {/* TOP ROW — banner (left) + parameters (right) */}
        <div className="top-row">
          <div className="top-left">

            {/* Global compliance banner */}
            <div className="banner" style={{background:gs.bg,border:`1px solid ${gs.bd}`,margin:0}}>
              <div className="bn-i">{globalStatus==="conforme"?"✅":globalStatus==="non_conforme"?"🚫":globalStatus==="exception"?"⚠️":"❓"}</div>
              <div>
                <div className="bn-t" style={{color:gs.tx}}>
                  {globalStatus==="conforme"?"Luminaire CONFORME au règlement"
                   :globalStatus==="non_conforme"?"Luminaire NON CONFORME au règlement"
                   :globalStatus==="exception"?"Conforme sous conditions — usage déclaré requis"
                   :"Renseignez les paramètres pour évaluer la conformité"}
                </div>
                <div className="bn-s">
                  {globalStatus==="conforme"?"ULR et température de couleur conformes pour la zone et l'usage sélectionnés."
                   :globalStatus==="non_conforme"?"Un ou plusieurs critères réglementaires ne sont pas respectés."
                   :globalStatus==="exception"?"Valable uniquement pour l'usage déclaré — vérifier auprès de l'inspecteur municipal."
                   :"Règlement 469-18 / 522-21 · RICEMM"}
                </div>
              </div>
              <div className="bn-r"></div>
            </div>

            {/* IES identification summary strip */}
            {ies?.meta && (ies.meta.manufac || ies.meta.luminaire || ies.meta.lumcat) && (
              <div style={{padding:"10px 14px",background:"rgba(255,255,255,0.02)",border:"1px solid rgba(255,255,255,0.05)",borderRadius:8,display:"flex",gap:16,flexWrap:"wrap"}}>
                {ies.meta.manufac && <div><div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em"}}>Fabricant</div><div style={{fontSize:11,color:"#94a3b8",fontWeight:600}}>{ies.meta.manufac}</div></div>}
                {ies.meta.luminaire && <div style={{flex:1,minWidth:0}}><div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em"}}>Luminaire</div><div style={{fontSize:11,color:"#cbd5e1",fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:"100%"}} title={ies.meta.luminaire}>{ies.meta.luminaire}</div></div>}
                {ies.meta.lumcat && <div><div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em"}}>N° catalogue</div><div style={{fontSize:11,color:"#94a3b8",fontWeight:600}}>{ies.meta.lumcat}</div></div>}
                {ies.detectedCCT && <div><div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em"}}>CCT</div><div style={{fontSize:11,color:"rgba(255,159,28,0.9)",fontWeight:700}}>{ies.detectedCCT} K</div></div>}
                {ies.detectedCRI && <div><div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em"}}>CRI</div><div style={{fontSize:11,color:"#94a3b8",fontWeight:600}}>{ies.detectedCRI}</div></div>}
              </div>
            )}
          </div>

          {/* Parameters card */}
          <div className="card" style={{margin:0}}>
            <div className="cl"><strong style={{color:"#94a3b8"}}>Installation</strong> et <strong style={{color:"#94a3b8"}}>usage</strong></div>

            <div className="pr">
              <div className="pl">Zone réglementaire</div>
              <select className="ps" value={zone} onChange={e=>setZone(e.target.value)}>
                {ZONES.map(z=><option key={z.id} value={z.id}>{z.label}</option>)}
              </select>
            </div>

            <div className="pr">
              <div className="pl">Usage / Application</div>
              <select className="ps" value={usage} onChange={e=>setUsage(e.target.value)}>
                {avUsages.map(u=><option key={u.id} value={u.id}>{u.label}</option>)}
              </select>
            </div>

            <div className="pr">
              <div className="pl">Hauteur de montage (m) — seuil : {curZone.heightThreshold} m</div>
              <input type="number" className="pi" min={0} max={30} step={0.5}
                value={height} onChange={e=>setHeight(Math.max(0,+e.target.value||0))}
                placeholder="0 = standard (limite 1%)"/>
              {height>0&&height<curZone.heightThreshold&&(
                <div style={{fontSize:9.5,color:"#fbbf24",marginTop:2}}>⚡ &lt;{curZone.heightThreshold}m → limite ULR assouplie à 2,5%</div>
              )}
            </div>
          </div>
        </div>

        {/* MID ROW — flux/polar (left) | CCT (right) */}
        <div className="mid-row">

          {/* LEFT: Orientation du flux + Polar */}
          <div className="mid-left">

            {/* Flux orientation card */}
            <div className="card">
              <div className="cl">① <strong style={{color:"#94a3b8"}}>Orientation</strong> du flux lumineux</div>

              {/* ULR */}
              <div style={{marginBottom:10}}>
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:4}}>
                  <span className="ck">ULR — Lumière vers le ciel</span>
                  <Chip status={ulrEval?.status||"unknown"}/>
                </div>
                <div style={{display:"flex",alignItems:"baseline",gap:6}}>
                  <span className="cv">{ulrPct}<span style={{fontSize:13,opacity:.35}}>%</span></span>
                  <span style={{fontSize:10,color:"#64748b"}}>limite : {(ulrLimit*100).toFixed(1)}%</span>
                </div>
                {ulrEval&&<div className="cm" style={{display:"none"}}>{ulrEval.msg}</div>}
                <div className="mw">
                  <div className="mt">
                    <div className="mf" style={{width:`${mFill}%`,background:ulrEval?.status==="conforme"?"#22c55e":ulrEval?.status==="non_conforme"?"#ef4444":"#374151"}}/>
                    <div className="mm" style={{left:`${m1}%`,background:"rgba(255,255,255,0.65)"}}/>
                    <div className="mm" style={{left:`${m25}%`,background:"rgba(255,255,255,0.35)"}}/>
                  </div>
                  <div className="mlw">
                    <span className="mlp" style={{left:"0%"}}>0%</span>
                    <span className="mlp" style={{left:`${m1}%`}}>1%</span>
                    <span className="mlp" style={{left:`${m25}%`}}>2,5%</span>
                    <span className="mlp" style={{left:"100%",transform:"translateX(-100%)"}}>5%+</span>
                  </div>
                </div>
              </div>

              {/* Lumens split — 3 values */}
              <div style={{display:"flex",gap:14,marginBottom:zone8090Eval?6:10,fontSize:10,color:"#64748b",flexWrap:"wrap"}}>
                <span>▲ <span style={{color:"#2dbcb4",fontWeight:600}}>{ies?aboveLm.toLocaleString("fr-CA"):"—"} lm</span> au-dessus</span>
                <span>▼ <span style={{color:"#ff9f1c",fontWeight:600}}>{ies?belowLm.toLocaleString("fr-CA"):"—"} lm</span> en-dessous</span>
                <span>◈ <span style={{color:"#c084fc",fontWeight:600}}>{ies?lm8090.toLocaleString("fr-CA"):"—"} lm</span>{" "}
                  <span style={{color:"#a855f7",fontWeight:600}}>({pct8090}%)</span>{" "}zone 80–90°</span>
              </div>

              {/* Zone 80-90° Sherbrooke compliance (art. 14.4.8 al. 2) */}
              {zone8090Eval && (
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",
                  marginBottom:10,padding:"6px 9px",borderRadius:6,
                  background:zone8090Eval.status==="conforme"?"rgba(34,197,94,0.05)":"rgba(239,68,68,0.07)",
                  border:`1px solid ${zone8090Eval.status==="conforme"?"rgba(34,197,94,0.2)":"rgba(239,68,68,0.25)"}`}}>
                  <div>
                    <div style={{fontSize:9.5,fontWeight:600,color:"#94a3b8"}}>Zone 80–90° — limite : 10%</div>
                    <div style={{fontSize:9,color:"#64748b",marginTop:2}}>{zone8090Eval.msg}</div>
                  </div>
                  <Chip status={zone8090Eval.status}/>
                </div>
              )}

              <div className="div-line"/>

              {/* BUG (Type C) or Beam angles (Type B) */}
              {isTypeC ? (
                <div style={{marginBottom:10}}>
                  <div className="ck" style={{marginBottom:6}}>Cote BUG</div>
                  <div style={{display:"flex",flexDirection:"column",gap:4}}>
                    {photClass
                      ? [["B",photClass.bug.B],["U",photClass.bug.U],["G",photClass.bug.G]].map(([l,v])=>(
                          <BugInline key={l} letter={l} value={v} desc={bugDesc[l]}/>
                        ))
                      : <span style={{fontSize:10,color:"#475569"}}>Chargez un fichier IES.</span>}
                  </div>
                </div>
              ) : (
                <div style={{marginBottom:10}}>
                  <div className="ck" style={{marginBottom:8}}>Ouverture du faisceau</div>
                  {beamAngles ? (<>
                    <div style={{fontSize:9.5,color:"#475569",marginBottom:10}}>
                      Intensité max. : <span style={{color:"#94a3b8",fontWeight:600}}>{beamAngles.maxCd.toLocaleString("fr-CA")} cd</span>
                      {" "}· Direction : α = <span style={{color:"#94a3b8"}}>{beamAngles.peakAlpha}°</span>
                      {" "}/ β = <span style={{color:"#94a3b8"}}>{beamAngles.peakBeta}°</span>
                    </div>
                    <div style={{display:"grid",gridTemplateColumns:"auto 1fr 1fr",gap:"4px 10px",alignItems:"center"}}>
                      <div/>
                      <div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em",textAlign:"center"}}>Vertical</div>
                      <div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em",textAlign:"center"}}>Horizontal</div>
                      <div style={{fontSize:9.5,color:"#64748b",whiteSpace:"nowrap"}}>Faisceau (50%)</div>
                      <div style={{textAlign:"center",fontFamily:"'Syne',sans-serif",fontSize:20,fontWeight:800,color:"#e2e8f0"}}>{beamAngles.beamV}°</div>
                      <div style={{textAlign:"center",fontFamily:"'Syne',sans-serif",fontSize:20,fontWeight:800,color:"#e2e8f0"}}>{beamAngles.beamH}°</div>
                      <div style={{fontSize:9.5,color:"#64748b",whiteSpace:"nowrap"}}>Champ (10%)</div>
                      <div style={{textAlign:"center",fontFamily:"'Syne',sans-serif",fontSize:16,fontWeight:700,color:"#94a3b8"}}>{beamAngles.fieldV}°</div>
                      <div style={{textAlign:"center",fontFamily:"'Syne',sans-serif",fontSize:16,fontWeight:700,color:"#94a3b8"}}>{beamAngles.fieldH}°</div>
                    </div>
                    <div style={{fontSize:8.5,color:"#334155",marginTop:8,lineHeight:1.5}}>
                      50% = faisceau · 10% = champ · Symétrie bilatérale prise en compte
                    </div>
                  </>) : <div style={{fontSize:10,color:"#475569"}}>Chargez un fichier IES Type B.</div>}
                </div>
              )}

              <div className="div-line"/>

              {/* Classification cutoff (Type C only) */}
              {isTypeC && (
                <div style={{marginBottom:10,display:"flex",alignItems:"center",gap:10}}>
                  <span className="ck">Classification cutoff</span>
                  {(()=>{
                    const c=photClass?.cutoff;
                    const cols={"Full Cutoff":"#22c55e","Cutoff":"#84cc16","Semi-Cutoff":"#fbbf24","Non-Cutoff":"#f87171","—":"#334155"};
                    const col=cols[c]||"#475569";
                    return <span className="cutoff-badge" style={{background:`${col}18`,border:`1px solid ${col}38`,color:col}}>{c||"—"}</span>;
                  })()}
                  {photClass&&<span style={{fontSize:9,color:"#475569"}}>cd(80°) {photClass.cd80pct}% · cd(90°) {photClass.cd90pct}%</span>}
                </div>
              )}

              <div className="div-line"/>

              {/* Tilt slider — last */}
              <div>
                <div className="th">
                  <div>
                    <div className="pl">
                      {isTypeC ? "Angle d'inclinaison" : "Angle d'orientation (Type B)"}
                    </div>
                  </div>
                  <div className="tv">{tilt>0?"+":""}{tilt}<span style={{fontSize:11,opacity:.45}}>°</span></div>
                </div>
                <input type="range" className="sl" min={-90} max={90} step={1} value={tilt} onChange={e=>setTilt(+e.target.value)}/>
                <div className="ss"><span>-90°</span><span>-45°</span><span>0°</span><span>+45°</span><span>+90°</span></div>
              </div>
            </div>

            {/* Polar diagram */}
            <div className="pc">
              <div className="pt">
              {isTypeC
                ? "Distribution photométrique — Plan vertical"
                : "Distribution photométrique Type B — Plan vertical"}
            </div>
              <div className="pw">
                {ies?<canvas ref={canvasRef}/>
                  :<div style={{display:"flex",alignItems:"center",justifyContent:"center",height:260,color:"#1e293b",fontSize:42}}>📐</div>}
              </div>
            </div>
          </div>{/* end mid-left */}

          <div className="mid-right">

            {/* CCT card */}
            <div className="card">
              <div className="cl">② Température de <strong style={{color:"#94a3b8"}}>couleur</strong> (CCT)</div>

              {ies?.detectedCCT&&(
                <div style={{fontSize:10,color:"rgba(255,159,28,0.65)",marginBottom:8}}>
                  🔍 Détecté dans le fichier IES : <strong style={{color:"rgba(255,159,28,0.85)"}}>{ies.detectedCCT} K</strong>
                </div>
              )}

              {/* Auto low-lumen badge — only shown when luminaire is actually < 1000 lm */}
              {totalLm > 0 && totalLm < 1000 && curZone.mrc==="hsg" && (
                <div style={{marginBottom:9,padding:"6px 10px",borderRadius:6,
                  background:"rgba(251,191,36,0.08)",
                  border:"1px solid rgba(251,191,36,0.3)",
                  display:"flex",alignItems:"center",gap:8}}>
                  <span style={{fontSize:14}}>⚡</span>
                  <div>
                    <div style={{fontSize:10,fontWeight:700,color:"#fbbf24"}}>
                      Flux calculé : {Math.round(totalLm).toLocaleString("fr-CA")} lm — Exception &lt; 1 000 lm active
                    </div>
                    <div style={{fontSize:8.5,color:"#475569",marginTop:1}}>
                      HSF/Granit : jusqu'à 3 000 K permis pour tous usages (CCT appliqué automatiquement)
                    </div>
                  </div>
                </div>
              )}

              <div className="cct-pre">
                {CCT_PRESETS.map(p=>(
                  <button key={p.k} className={`cpb ${cct===p.k?"ac":""}`}
                    onClick={()=>{setCct(p.k);setCctStr(String(p.k));}} title={p.note}>
                    <div className="cd" style={{background:cctToRGB(p.k),boxShadow:`0 0 5px ${cctToRGB(p.k)}44`}}/>
                    <span className="ck2">{p.lbl}</span>
                  </button>
                ))}
              </div>

              <div className="cmr">
                <div className="csw" style={{background:cctToRGB(cct),boxShadow:`0 0 7px ${cctToRGB(cct)}40`}}/>
                <input type="number" className="ci" value={cctStr}
                  onChange={e=>setCctStr(e.target.value)}
                  onBlur={commitCct} onKeyDown={e=>e.key==="Enter"&&commitCct()}
                  placeholder="Valeur manuelle"/>
                <span className="cu">K</span>
              </div>

              <div className="csbar">
                {[{p:0,l:"1 800"},{p:22,l:"2 200"},{p:44,l:"3 000"},{p:65,l:"4 000"},{p:100,l:"6 500"}].map(({p,l})=>(
                  <span key={l} className="cst" style={{left:`${p}%`}}>{l}</span>
                ))}
              </div>

              <div style={{marginTop:20}}>
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:3}}>
                  <span className="ck">{cct} K — {USAGES.find(u=>u.id===usage)?.label}</span>
                  <Chip status={cctEval?.status||"unknown"}/>
                </div>
                {cctEval&&<div className="cm">{cctEval.msg}</div>}
              </div>

              <div className="crl">
                {[
                  {c:"#4ade80",t:"≤ 2 200 K — Tous usages"},
                  {c:"#fbbf24",t: curZone.mrc==="sh"
                    ? "2 200–3 000 K — Étalage commercial · Entrée de bâtiment / marquise / porte cochère (Sherbrooke)"
                    : `2 200–3 000 K — Étalage commercial · Luminaire de <1 000 lm (HSF/Granit)${usage==="entree_sh"||usage==="entree_sh_mq" ? "" : ""}`},
                  {c:"#fb923c",t: curZone.mrc==="sh"
                    ? "3 000–4 000 K — Pompe à essence"
                    : "3 000–4 000 K — Pompe à essence · Terrain de sport (HSF/Granit)"},
                  {c:"#f87171",t: curZone.mrc==="sh"
                    ? "> 4 000 K — Interdit · exception : Terrain de sport (Sherbrooke)"
                    : "> 4 000 K — Interdit"},
                ].map(({c,t})=>(
                  <div key={c} className="cr">
                    <div className="crd" style={{background:c}}/>
                    <span style={{color:"#64748b"}}>{t}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Timing card */}
            <div className="card">
              <div className="cl"><strong style={{color:"#94a3b8"}}>Période</strong> d'éclairage — Extinction</div>
              {timing?(
                <div className="tbox" style={{
                  background:timing.exempt?"rgba(34,197,94,0.05)":"rgba(255,159,28,0.05)",
                  border:`1px solid ${timing.exempt?"rgba(34,197,94,0.18)":"rgba(255,159,28,0.18)"}`,
                }}>
                  <div className="th2" style={{color:timing.exempt?"#22c55e":"#ff9f1c"}}>
                    {timing.exempt?"Exemption d'extinction obligatoire":`Couvre-feu : ${timing.curfew||"—"}`}
                  </div>
                  <div style={{display:"flex",alignItems:"center"}}>
                    {timing.curfew&&!timing.exempt&&<span className="tcf" style={{color:"#ff9f1c"}}>{timing.curfew}</span>}
                    <div>
                      <div className="ta" style={{color:timing.exempt?"#4ade80":"#e2e8f0"}}>{timing.action}</div>
                      {timing.note&&<div className="tn">{timing.note}</div>}
                    </div>
                  </div>
                  <div style={{fontSize:9.5,color:"#475569",marginTop:6}}>
                    {curZone.mrc==="hsg" ? "RCI 469-18 art. 5.4 (HSF) · RCI 2020-11 art. 4.4 (Granit)" : "R.1200 art. 14.4.7 — Sherbrooke"}
                  </div>
                </div>
              ):<div style={{fontSize:10,color:"#64748b"}}>Sélectionner un usage.</div>}

              {/* CNÉB 4.2.4 note — applicable to commercial/institutional buildings */}
              {usage!=="residentiel"&&usage!=="rue"&&usage!=="perimetre"&&usage!=="entree_bat"&&usage!=="entree_sh"&&usage!=="entree_sh_mq"&&(
                <div style={{marginTop:9,padding:"8px 11px",background:"rgba(99,102,241,0.06)",
                  border:"1px solid rgba(99,102,241,0.18)",borderRadius:6}}>
                  <div style={{fontSize:9,fontWeight:700,color:"#818cf8",letterSpacing:".06em",
                    textTransform:"uppercase",marginBottom:4}}>CNÉB 2020 — art. 4.2.4</div>
                  <div style={{fontSize:9.5,color:"#94a3b8",lineHeight:1.6}}>
                    {(usage==="miseenlumiere"||usage==="paysager") ? (<>
                      <span style={{color:"#f87171",fontWeight:600}}>Extinction obligatoire</span>
                      {" "}pour l'éclairage de façade et l'éclairage paysager.
                      {" "}Période : de minuit (ou à la fermeture si avant) jusqu'à 6h (ou à l'ouverture si après).
                    </>) : (<>
                      <span style={{color:"#fbbf24",fontWeight:600}}>Réduction d'au moins 30%</span>
                      {" "}de l'éclairage extérieur requise.
                      {" "}Période : de minuit au plus tard (ou à la fermeture si avant) jusqu'à 6h au plus tôt (ou à l'ouverture si après).
                      {!timing?.exempt&&(
                        <span style={{color:"#c7d2fe"}}>{" "}Lorsque le couvre-feu RICEMM est plus restrictif, c'est celui-ci qui s'applique.</span>
                      )}
                    </>)}
                  </div>
                  <div style={{fontSize:8.5,color:"#4f46e5",marginTop:4}}>
                    CNÉB 2020 (Chap. I.1, Code de construction du Québec) — s'applique aux nouveaux bâtiments et agrandissements visés
                  </div>
                </div>
              )}
            </div>

            {/* Simulation d'éclairement */}
            <div className="card">
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:simOn?10:0}}>
                <div className="cl" style={{margin:0}}>Simulation d'<strong style={{color:"#94a3b8"}}>éclairement</strong> au sol</div>
                <label style={{display:"flex",alignItems:"center",gap:7,cursor:"pointer"}}>
                  <span style={{fontSize:9.5,color:simOn?"#94a3b8":"#475569"}}>{simOn?"Activé":"Désactivé"}</span>
                  <div style={{position:"relative",width:34,height:18,cursor:"pointer"}} onClick={()=>setSimOn(v=>!v)}>
                    <div style={{position:"absolute",inset:0,borderRadius:99,background:simOn?"rgba(34,197,94,0.5)":"rgba(255,255,255,0.1)",transition:"background .2s"}}/>
                    <div style={{position:"absolute",top:2,left:simOn?18:2,width:14,height:14,borderRadius:50,background:"#fff",transition:"left .2s",boxShadow:"0 1px 3px rgba(0,0,0,0.4)"}}/>
                  </div>
                </label>
              </div>

              {simOn && (<>
                {height <= 0 && (
                  <div style={{padding:"6px 10px",background:"rgba(251,191,36,0.08)",border:"1px solid rgba(251,191,36,0.25)",borderRadius:5,fontSize:9.5,color:"#fbbf24",marginBottom:10}}>
                    ⚠ Entrez une hauteur de montage dans «Installation et usage» pour activer la simulation.
                  </div>
                )}

                {/* Grid dimensions */}
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:10}}>
                  <div className="p-row" style={{marginBottom:0}}>
                    <div className="pl">Largeur (m)</div>
                    <input type="number" className="pi" min={2} max={100} step={1} value={simW} onChange={e=>setSimW(Math.max(2,+e.target.value||10))}/>
                  </div>
                  <div className="p-row" style={{marginBottom:0}}>
                    <div className="pl">Profondeur (m)</div>
                    <input type="number" className="pi" min={2} max={100} step={1} value={simH} onChange={e=>setSimH(Math.max(2,+e.target.value||10))}/>
                  </div>
                </div>

                <div style={{fontSize:9,color:"#475569",marginBottom:10}}>
                  Luminaire à ({simLumX>=0?"+":""}{simLumX}m, {simLumY>=0?"+":""}{simLumY}m) · Hauteur : {height>0?`${height} m`:"non définie"} · Inclinaison : {tilt>0?"+":""}{tilt}° · Grille {NX}×{NY} pts
                </div>

                {/* Luminaire position */}
                <div style={{marginBottom:10,padding:"8px 10px",background:"rgba(255,255,255,0.02)",borderRadius:6}}>
                  <div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em",marginBottom:6}}>Position du luminaire sur la grille (m)</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:6}}>
                    <div className="p-row" style={{marginBottom:0}}>
                      <div className="pl">Décalage X (est/ouest)</div>
                      <input type="number" className="pi" step={0.5} min={-simW/2} max={simW/2} value={simLumX} onChange={e=>setSimLumX(Math.max(-simW/2,Math.min(simW/2,+e.target.value||0)))}/>
                    </div>
                    <div className="p-row" style={{marginBottom:0}}>
                      <div className="pl">Décalage Y (nord/sud)</div>
                      <input type="number" className="pi" step={0.5} min={-simH/2} max={simH/2} value={simLumY} onChange={e=>setSimLumY(Math.max(-simH/2,Math.min(simH/2,+e.target.value||0)))}/>
                    </div>
                  </div>
                  <div style={{fontSize:8.5,color:"#334155"}}>💡 Vous pouvez aussi cliquer directement sur la carte pour déplacer le luminaire</div>
                  {(simLumX!==0||simLumY!==0)&&(
                    <button onClick={()=>{setSimLumX(0);setSimLumY(0);}} style={{marginTop:6,padding:"3px 10px",fontSize:9,cursor:"pointer",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:5,color:"#64748b"}}>↺ Recentrer</button>
                  )}
                </div>

                {/* Rotation azimutale */}
                <div style={{marginBottom:10,padding:"8px 10px",background:"rgba(255,255,255,0.02)",borderRadius:6}}>
                  <div style={{display:"flex",alignItems:"baseline",justifyContent:"space-between",marginBottom:6}}>
                    <div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em"}}>Rotation azimutale du luminaire</div>
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      <span style={{fontFamily:"'Syne',sans-serif",fontSize:17,fontWeight:700,color:"#c084fc"}}>{simRotation}°</span>
                      {simRotation!==0&&(<button onClick={()=>setSimRotation(0)} style={{padding:"2px 7px",fontSize:8.5,cursor:"pointer",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:4,color:"#64748b"}}>↺ 0°</button>)}
                    </div>
                  </div>
                  <input type="range" className="sl" min={0} max={359} step={1} value={simRotation} onChange={e=>setSimRotation(+e.target.value)}/>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:8,color:"#334155",marginTop:4}}>
                    <span>0° (N)</span><span>90° (E)</span><span>180° (S)</span><span>270° (O)</span><span>359°</span>
                  </div>
                  {/* Compass rose */}
                  <div style={{display:"flex",justifyContent:"center",marginTop:8}}>
                    <div style={{position:"relative",width:56,height:56}}>
                      <div style={{position:"absolute",inset:0,borderRadius:"50%",border:"1px solid rgba(255,255,255,0.1)",background:"rgba(255,255,255,0.02)"}}/>
                      {[{l:"N",r:0},{l:"E",r:90},{l:"S",r:180},{l:"O",r:270}].map(({l,r})=>{
                        const rad=r*Math.PI/180;
                        return(<span key={l} style={{position:"absolute",fontSize:8,color:"#475569",fontWeight:600,left:`${28+Math.sin(rad)*22}px`,top:`${28-Math.cos(rad)*22}px`,transform:"translate(-50%,-50%)"}}>{l}</span>);
                      })}
                      {(()=>{const rad=simRotation*Math.PI/180,ex=28+Math.sin(rad)*20,ey=28-Math.cos(rad)*20;return(<svg style={{position:"absolute",inset:0,width:"100%",height:"100%"}} viewBox="0 0 56 56"><line x1="28" y1="28" x2={ex} y2={ey} stroke="rgba(192,132,252,0.9)" strokeWidth="2"/><circle cx={ex} cy={ey} r="3" fill="rgba(192,132,252,0.9)"/></svg>);})()}
                    </div>
                  </div>
                  <div style={{fontSize:8.5,color:"#334155",marginTop:5,textAlign:"center"}}>La flèche dorée sur la carte indique la direction du faisceau</div>
                </div>

                {/* Regulatory limit */}
                {luxEntry&&(
                  <div style={{marginBottom:10,padding:"8px 10px",background:"rgba(255,255,255,0.02)",borderRadius:6}}>
                    <div style={{fontSize:9,color:"#475569",textTransform:"uppercase",letterSpacing:".07em",marginBottom:6}}>Limite réglementaire — {luxEntry.label}</div>
                    {luxIsRoadBased?(<>
                      <div style={{display:"flex",gap:6,marginBottom:6}}>
                        {["artere","collectrice","locale"].map(rc=>(
                          <button key={rc} onClick={()=>setRoadCls(rc)} style={{flex:1,padding:"4px 0",borderRadius:5,cursor:"pointer",fontSize:9.5,fontWeight:600,background:roadCls===rc?"rgba(99,102,241,0.2)":"rgba(255,255,255,0.03)",border:`1px solid ${roadCls===rc?"rgba(99,102,241,0.5)":"rgba(255,255,255,0.07)"}`,color:roadCls===rc?"#a5b4fc":"#64748b"}}>
                            {rc==="artere"?"Artère":rc==="collectrice"?"Collectrice":"Locale"}
                          </button>
                        ))}
                      </div>
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                        <span style={{fontSize:10,color:"#64748b"}}>Max. moy. maintenu : <strong style={{color:"#a5b4fc"}}>{luxEntry[roadCls]} lux</strong></span>
                        <span style={{fontSize:8.5,color:"#334155"}}>Sherbrooke art. 14.4.5</span>
                      </div>
                    </>):(<>
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                        <span style={{fontSize:10,color:"#64748b"}}>Max. moy. maintenu ({zone==="z1"?"Zone 1":"Zone 2"}) : <strong style={{color:"#a5b4fc"}}>{limitLux} lux</strong></span>
                        <span style={{fontSize:8.5,color:"#334155"}}>RCI 469-18 / 2020-11</span>
                      </div>
                    </>)}
                  </div>
                )}

                {/* Results */}
                {simResult&&(<>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:6,marginBottom:10}}>
                    {[
                      {lbl:"Moy. calculée",val:`${avgLux.toFixed(1)} lux`,color:luxStatus==="conforme"?"#4ade80":luxStatus==="non_conforme"?"#f87171":"#94a3b8"},
                      {lbl:"Max. calculée",val:`${maxLux.toFixed(1)} lux`,color:"#94a3b8"},
                      {lbl:"Limite",val:limitLux>0?`${limitLux} lux`:"N/D",color:"#a5b4fc"},
                    ].map(({lbl,val,color})=>(
                      <div key={lbl} style={{background:"rgba(255,255,255,0.02)",borderRadius:6,padding:"7px 9px"}}>
                        <div style={{fontSize:8.5,color:"#475569",textTransform:"uppercase",letterSpacing:".06em",marginBottom:2}}>{lbl}</div>
                        <div style={{fontFamily:"'Syne',sans-serif",fontSize:16,fontWeight:700,color}}>{val}</div>
                      </div>
                    ))}
                  </div>
                  {luxStatus&&(
                    <div style={{marginBottom:8,padding:"5px 9px",borderRadius:5,fontSize:10,background:luxStatus==="conforme"?"rgba(34,197,94,0.07)":"rgba(239,68,68,0.08)",border:`1px solid ${luxStatus==="conforme"?"rgba(34,197,94,0.2)":"rgba(239,68,68,0.25)"}`,color:luxStatus==="conforme"?"#4ade80":"#f87171",fontWeight:600}}>
                      {luxStatus==="conforme"?`✓ Moyenne (${avgLux.toFixed(1)} lux) ≤ limite (${limitLux} lux) — CONFORME`:`✕ Moyenne (${avgLux.toFixed(1)} lux) > limite (${limitLux} lux) — NON CONFORME`}
                    </div>
                  )}
                  {/* Heatmap */}
                  <div style={{width:"100%",borderRadius:7,overflow:"hidden",border:"1px solid rgba(255,255,255,0.06)",cursor:"crosshair"}} onClick={handleHeatmapClick}>
                    <canvas ref={heatmapRef}/>
                  </div>
                  <div style={{fontSize:8.5,color:"#334155",marginTop:5,textAlign:"center"}}>Cliquer sur la carte pour repositionner le luminaire (💡)</div>
                </>)}

                {!simResult&&height>0&&(
                  <div style={{textAlign:"center",padding:"20px 0",fontSize:10,color:"#334155"}}>Calcul en cours…</div>
                )}

                <div style={{fontSize:8.5,color:"#1e293b",marginTop:8,lineHeight:1.6}}>
                  Calcul point-par-point (formule inverse carré, photométrie IES réelle). Un seul luminaire est modélisé.
                </div>
              </>)}
            </div>

          </div>{/* end mid-right */}

        </div>{/* end mid-row */}

        {/* BOTTOM ROW — identification (left) | photometric data (right) */}
        <div className="bot-row">

          {/* Identification du luminaire */}
          <div className="card">
            <div className="cl">Identification du luminaire</div>
            {ies?.meta ? (() => {
              const m = ies.meta;
              const fields = [
                { label:"Fabricant",             val:m.manufac },
                { label:"Luminaire",             val:m.luminaire },
                { label:"N° catalogue",          val:m.lumcat },
                { label:"Lampe / Source DEL",    val:m.lamp },
                { label:"N° catalogue lampe",    val:m.lampcat },
                { label:"Ballast / Pilote",      val:m.driver||m.ballast },
                { label:"N° catalogue pilote",   val:m.drivercat||m.ballastcat },
                { label:"CCT (déclaré)",         val:m.cct },
                { label:"IRC / CRI",             val:m.cri },
                { label:"Date du test",          val:m.testdate },
                { label:"Révision",              val:m.issue },
                { label:"Puissance déclarée",    val:m.power },
                { label:"Autres infos",          val:m.other },
              ].filter(f => f.val);
              return fields.length > 0
                ? fields.map(({label,val}) => (
                    <div className="meta-full" key={label}>
                      <div className="meta-label">{label}</div>
                      <div>{val}</div>
                    </div>
                  ))
                : <div style={{fontSize:11,color:"#475569"}}>Aucune métadonnée dans ce fichier IES.</div>;
            })()
            : <div style={{fontSize:11,color:"#475569"}}>Chargez un fichier IES.</div>}
          </div>

          {/* Données photométriques calculées */}
          <div className="card">
            <div className="cl">Données photométriques</div>
            {[
              ["Flux total", ies ? `${Math.round(totalLm).toLocaleString("fr-CA")} lm (${lmSource})` : "—"],
              ["Puissance (IES)",    ies&&ies.watts>0 ? `${ies.watts.toFixed(0)} W` : "—"],
              ["Efficacité (calc.)", ies&&ies.watts>0&&totalLm>0 ? `${efficacy} lm/W` : "—"],
            ].map(([k,v])=>(
              <div className="spr" key={k}><span className="spk">{k}</span><span className="spv">{v}</span></div>
            ))}
          </div>

        </div>

        {/* REG NOTE */}
        <div className="rn">
          <strong>Sources</strong> — HSF : RCI 469-18 (amend. 522-21) · Granit : RCI 2020-11 · Sherbrooke : Règl. 1200, Chap. 14, Sect. 4 (1200-177) · Classification BUG : IES TM-15 · Coupe-flux : IESNA<br/>
          <strong>⚠ Avis</strong> : Outil indicatif. Consulter un inspecteur municipal ou la MRC pour toute décision officielle.
        </div>

      </div>
    </div>
  </>);
}

// Mount
const _root = ReactDOM.createRoot(document.getElementById('root'));
_root.render(<App/>);
