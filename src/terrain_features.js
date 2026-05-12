import * as THREE from 'three';
import * as CANNON from 'cannon-es';

// Simple utilities to add a river path, carve it into an existing terrain matrix,
// and create water meshes (with a small animated shader) along the path.

let _waterMeshes = [];
let _waterMaterial = null;
let _time = 0;
let _sceneRef = null;
let _terrainRef = null;
let _worldRef = null;
let _waterfalls = [];

function randRange(min, max){ return Math.random()*(max-min)+min; }

// Generate a simple river path by random-walking from a high point toward an edge
function generateRiverPath(opts = {}){
  const { width = 200, depth = 200, startX = 0, startZ = 60, length = 120, meander=0.9 } = opts;
  const pts = [];
  let x = startX, z = startZ;
  pts.push({x,z});
  for(let i=0;i<Math.max(8, length/6); i++){
    // bias toward -Z (downhill toward center) with some lateral meander
    const dx = (Math.random()-0.5) * 6 * (1-meander);
    const dz = -(4 + Math.random()*3);
    x += dx; z += dz;
    // clamp to bounds
    x = Math.max(-width/2 + 4, Math.min(width/2 - 4, x));
    z = Math.max(-depth/2 + 4, Math.min(depth/2 - 4, z));
    pts.push({x,z});
    if(Math.abs(z) > depth/2 - 4) break; // reached edge
  }
  return pts;
}

// carve the river into height matrix (in-place). path is array of {x,z}
function carveRiverIntoMatrix(matrix, terrain, path, riverWidth = 4, bedDepth = 2){
  const nx = terrain.segX + 1; const nz = terrain.segZ + 1;
  const halfW = terrain.width/2, halfD = terrain.depth/2;
  const es = terrain.elementSize;
  // for each cell compute distance to polyline
  for(let iz=0; iz<nz; iz++){
    for(let ix=0; ix<nx; ix++){
      const wx = (ix/(nx-1) - 0.5) * terrain.width;
      const wz = (iz/(nz-1) - 0.5) * terrain.depth;
      let minD = Infinity;
      for(let k=0;k<path.length-1;k++){
        const a = path[k], b = path[k+1];
        const vx = b.x - a.x; const vz = b.z - a.z;
        const denom = (vx*vx + vz*vz) || 1;
        const t = Math.max(0, Math.min(1, ((wx - a.x)*vx + (wz - a.z)*vz) / denom));
        const px = a.x + t*vx; const pz = a.z + t*vz;
        const dx = wx - px; const dz = wz - pz;
        const d = Math.sqrt(dx*dx + dz*dz);
        if(d < minD) minD = d;
      }
      // gaussian falloff
      const sigma = riverWidth * 0.6;
      const fall = Math.exp(- (minD*minD) / (2 * sigma * sigma));
      // lower bed, stronger at center
      matrix[iz][ix] = matrix[iz][ix] - fall * bedDepth;
      // clamp min to avoid extreme negatives
      matrix[iz][ix] = Math.max(-10, matrix[iz][ix]);
    }
  }
}

function createWaterMaterial(){
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(0x2a66ff) },
      uOpacity: { value: 0.6 },
      uFlow: { value: 1.0 }
    },
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vPos;
      void main(){
        vUv = uv;
        vPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime; uniform vec3 uColor; uniform float uOpacity; uniform float uFlow;
      varying vec2 vUv; varying vec3 vPos;
      void main(){
        // simple moving waves using sin on uv + time
        float waves = 0.0;
        waves += 0.4 * sin((vUv.x + uTime * 0.12 * uFlow) * 12.0);
        waves += 0.25 * sin((vUv.y + uTime * 0.15 * uFlow) * 6.0 + 0.6);
        float a = 0.5 + 0.5 * waves;
        // fresnel-like edge
        float edge = 1.0 - smoothstep(0.0, 1.0, length(vUv - vec2(0.5)) * 1.2);
        float alpha = clamp(uOpacity * (0.6 + 0.6 * a) * edge, 0.12, 0.85);
        vec3 c = mix(uColor * 0.6, uColor, 0.8 + 0.4 * a);
        gl_FragColor = vec4(c, alpha);
      }
    `
  });
  return mat;
}

// create rectangular water planes along each segment of the river path
function sampleHeightFromMatrix(terrain, x, z){
  if(!terrain || !terrain.matrix) return 0;
  const halfW = terrain.width/2, halfD = terrain.depth/2;
  const ix = (x + halfW) / terrain.elementSize; const iz = (z + halfD) / terrain.elementSize;
  const i0 = Math.floor(ix); const j0 = Math.floor(iz);
  const cols = terrain.segX+1; const rows = terrain.segZ+1;
  if(i0 < 0 || j0 < 0 || i0 >= cols-1 || j0 >= rows-1) return 0;
  const tx = ix - i0; const tz = iz - j0;
  const h00 = terrain.matrix[j0][i0];
  const h10 = terrain.matrix[j0][i0+1];
  const h01 = terrain.matrix[j0+1][i0];
  const h11 = terrain.matrix[j0+1][i0+1];
  const h0 = h00*(1-tx) + h10*tx;
  const h1 = h01*(1-tx) + h11*tx;
  return h0*(1-tz) + h1*tz;
}

function createWaterMeshes(scene, terrain, path, options={}){
  const meshes = [];
  const waterLevelOffset = options.waterLevelOffset || 0.02;
  const width = options.riverWidth || 4;
  for(let k=0;k<path.length-1;k++){
    const a = path[k], b = path[k+1];
    const dx = b.x - a.x; const dz = b.z - a.z;
    const len = Math.hypot(dx,dz) || 1;
    const ang = Math.atan2(dz, dx);
    const geom = new THREE.PlaneGeometry(len + width*0.8, width * 1.4, 1, 1);
    geom.rotateX(-Math.PI/2);
    const mat = _waterMaterial || createWaterMaterial(); _waterMaterial = mat;
    const m = new THREE.Mesh(geom, mat);
    // position at segment center
    const mx = (a.x + b.x)/2; const mz = (a.z + b.z)/2;
    const hy = sampleHeightFromMatrix(terrain, mx, mz);
    m.position.set(mx, hy + waterLevelOffset, mz);
    m.rotation.y = -ang;
    m.receiveShadow = false; m.castShadow = false;
    scene.add(m);
    meshes.push(m);
  }
  return meshes;
}

// rebuild terrain mesh positions and physics heightfield after carving
function applyMatrixToTerrain(terrain){
  if(!terrain || !terrain.mesh || !terrain.matrix) return;
  const geo = terrain.mesh.geometry;
  const pos = geo.attributes.position;
  let idx = 0;
  const cols = terrain.segX + 1; const rows = terrain.segZ + 1;
  for(let iz=0; iz<rows; iz++){
    for(let ix=0; ix<cols; ix++){
      const h = terrain.matrix[iz][ix];
      pos.setZ(idx, h);
      idx++;
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  // rebuild cannon heightfield: remove old and create new
  try{
    if(terrain.hfBody){
      try{ _worldRef.removeBody(terrain.hfBody); }catch(e){}
    }
    const elementSize = terrain.elementSize;
    const hfShape = new CANNON.Heightfield(terrain.matrix, { elementSize });
    const hfBody = new CANNON.Body({ mass: 0 });
    hfBody.addShape(hfShape);
    hfBody.position.set(-terrain.width/2, 0, -terrain.depth/2);
    hfBody.quaternion.setFromEuler(-Math.PI/2, 0, 0);
    _worldRef.addBody(hfBody);
    terrain.hfBody = hfBody;
  }catch(e){ console.warn('applyMatrixToTerrain: failed to rebuild heightfield', e); }
}

export function initWaterFeatures(scene, terrain, world, opts = {}){
  _sceneRef = scene; _terrainRef = terrain; _worldRef = world;
  // example: create a river path from near top-center toward bottom edge
  const seed = opts.seed || Math.floor(Math.random()*99999);
  Math.seedrandom ? Math.seedrandom(seed) : null;
  const startX = opts.startX !== undefined ? opts.startX : 0;
  const startZ = opts.startZ !== undefined ? opts.startZ : Math.max(terrain.depth/4, terrain.depth/2 - 8);
  const path = generateRiverPath({ width: terrain.width, depth: terrain.depth, startX, startZ, length: 160, meander: 0.88 });
  // carve river into matrix
  carveRiverIntoMatrix(terrain.matrix, terrain, path, opts.riverWidth || 4, opts.bedDepth || 2);
  // apply to visual + physics
  terrain.getHeightAt = terrain.getHeightAt || function(x,z){ return 0; };
  applyMatrixToTerrain(terrain);
  // create water segment meshes along the path
  _waterMaterial = createWaterMaterial();
  _waterMeshes = createWaterMeshes(scene, terrain, path, { riverWidth: opts.riverWidth || 4, waterLevelOffset: opts.waterLevelOffset || 0.02 });
  // expose simple helper to query whether point is in water by checking distance to path
  const helper = {
    path,
    isPointInWater(x,z){
      let minD = Infinity;
      for(let k=0;k<path.length-1;k++){
        const a = path[k], b = path[k+1];
        const vx = b.x - a.x; const vz = b.z - a.z; const denom = (vx*vx + vz*vz) || 1;
        const t = Math.max(0, Math.min(1, ((x - a.x)*vx + (z - a.z)*vz) / denom));
        const px = a.x + t*vx; const pz = a.z + t*vz; const d = Math.hypot(x-px, z-pz);
        if(d < minD) minD = d;
      }
      return minD <= (opts.riverWidth || 4) * 0.8;
    }
  };
  // attach helper to terrain for convenience
  terrain.waterHelper = helper;
  return helper;
}

export function updateWaterFeatures(dt){
  _time += dt;
  if(_waterMaterial) _waterMaterial.uniforms.uTime.value = _time;
  // slight bobbing of water meshes to keep them visually consistent when terrain deforms
  if(_waterMeshes && _waterMeshes.length){
    for(const m of _waterMeshes){
      // sample underlying terrain height and keep water slightly above it
      if(_terrainRef){
        const hy = sampleHeightFromMatrix(_terrainRef, m.position.x, m.position.z) + 0.02;
        m.position.y = hy;
      }
    }
  }
  // update waterfall particle emitters
  if(_waterfalls && _waterfalls.length){
    for(const w of _waterfalls){
      if(!w.particles) continue;
      const p = w.particles;
      const posAttr = p.points.geometry.attributes.position;
      const velArr = p.velocities || p.velocities === undefined ? p.geom.getAttribute('aVelocity').array : p.velocities;
      const lifeArr = p.life || p.life === undefined ? p.geom.getAttribute('aLife').array : p.life;
      for(let i=0;i<p.maxP;i++){
        const ix = i*3;
        // update velocity Y with gravity
        velArr[ix+1] -= 9.82 * dt * 0.2;
        posAttr.array[ix] += velArr[ix] * dt;
        posAttr.array[ix+1] += velArr[ix+1] * dt;
        posAttr.array[ix+2] += velArr[ix+2] * dt;
        lifeArr[i] -= dt;
        if(lifeArr[i] <= 0 || posAttr.array[ix+1] < w.bottom.y - 1.0){
          // respawn near top
          const rx = (Math.random()-0.5) * 0.6 * (w.drop/1.5 + 1);
          const rz = (Math.random()-0.5) * 0.6;
          posAttr.array[ix] = w.top.x + rx;
          posAttr.array[ix+1] = w.top.y - Math.random()*0.2;
          posAttr.array[ix+2] = w.top.z + rz;
          velArr[ix] = rx * 0.5;
          velArr[ix+1] = 1.2 + Math.random()*1.4;
          velArr[ix+2] = rz * 0.5;
          lifeArr[i] = 0.4 + Math.random()*0.8;
        }
      }
      posAttr.needsUpdate = true;
    }
  }
}

export function isPointInWater(x,z){
  if(!_terrainRef || !_terrainRef.waterHelper) return false;
  return _terrainRef.waterHelper.isPointInWater(x,z);
}

// detect waterfall sites along a path and spawn waterfall prefabs + falling-water planes
export function spawnWaterfalls(scene, terrain, path, waterfallPrefab, options = {}){
  if(!path || path.length < 2) return [];
  const threshold = options.dropThreshold || 1.0; // minimal height drop to consider a waterfall
  const created = [];
  for(let k=0;k<path.length-1;k++){
    const a = path[k], b = path[k+1];
    const ha = sampleHeightFromMatrix(terrain, a.x, a.z);
    const hb = sampleHeightFromMatrix(terrain, b.x, b.z);
    const drop = ha - hb;
    if(drop > threshold){
      // place waterfall at point a (top of drop)
      try{
        const obj = waterfallPrefab.clone(true);
        // compute angle to face downstream (from a to b)
        const ang = Math.atan2(b.z - a.z, b.x - a.x);
        obj.position.set(a.x, ha, a.z);
        obj.rotation.set(0, -ang + Math.PI/2, 0);
        obj.traverse(c=>{ if(c.isMesh){ c.castShadow = true; c.receiveShadow = false; } });
        scene.add(obj);
        // add simple falling water plane beneath the waterfall with the same water shader
        const fallLen = Math.max(1.0, Math.min(drop * 1.5, 6.0));
        const planeGeo = new THREE.PlaneGeometry(fallLen*0.8, drop);
        planeGeo.rotateX(-Math.PI/2);
        const mat = _waterMaterial ? _waterMaterial.clone() : createWaterMaterial();
        const plane = new THREE.Mesh(planeGeo, mat);
        // position plane slightly in front of cliff (leaning along flow direction)
        const midX = a.x + (b.x - a.x) * 0.25;
        const midZ = a.z + (b.z - a.z) * 0.25;
        plane.position.set(midX, ha - drop/2, midZ);
        plane.rotation.y = -ang;
        plane.material.transparent = true;
        plane.material.uniforms = mat.uniforms || { uTime: { value: 0 } };
        scene.add(plane);
        // prepare created item so overlay and effects can attach to it
        const createdItem = { prefab: obj, plane, top: {x:a.x,y:ha,z:a.z}, bottom: {x:b.x,y:hb,z:b.z}, drop };
        // if tileset overlay requested, add overlay plane using tileset UVs
        if(options.tileset && Number.isInteger(options.overlayTile)){
          try{
            const tileset = options.tileset;
            const tIdx = options.overlayTile;
            const cols = tileset.cols; const rows = tileset.rows;
            const col = tIdx % cols; const row = Math.floor(tIdx / cols);
            const u0 = (col * tileset.tileW) / tileset.imgW;
            const v0 = 1.0 - ((row+1) * tileset.tileH) / tileset.imgH;
            const u1 = ((col+1) * tileset.tileW) / tileset.imgW;
            const v1 = 1.0 - (row * tileset.tileH) / tileset.imgH;
            const ovGeo = new THREE.PlaneGeometry(Math.max(1, drop*0.9), drop);
            ovGeo.rotateX(-Math.PI/2);
            // set UVs
            const uv = ovGeo.attributes.uv.array;
            uv[0] = u0; uv[1] = v0; uv[2] = u1; uv[3] = v0; uv[4] = u1; uv[5] = v1; uv[6] = u0; uv[7] = v1;
            ovGeo.attributes.uv.needsUpdate = true;
            const ovMat = new THREE.MeshBasicMaterial({ map: tileset.texture, transparent: true, depthWrite: false });
            const ov = new THREE.Mesh(ovGeo, ovMat);
            ov.position.set(midX, ha - drop/2, midZ);
            ov.rotation.y = -ang;
            ov.renderOrder = 999;
            scene.add(ov);
            // attach overlay reference
            createdItem.overlay = ov;
          }catch(e){ console.warn('waterfall overlay failed', e); }
        }
        // create particle spray emitter for this waterfall
        try{
          const maxP = options.particleCount || 80;
          const positions = new Float32Array(maxP * 3);
          const velocities = new Float32Array(maxP * 3);
          const life = new Float32Array(maxP);
          for(let i=0;i<maxP;i++){
            const rx = (Math.random()-0.5) * 0.6 * (drop/1.5 + 1);
            const ry = (Math.random()*0.4) + 0.2;
            const rz = (Math.random()-0.5) * 0.6;
            positions[i*3+0] = a.x + rx;
            positions[i*3+1] = ha - Math.random()*0.2;
            positions[i*3+2] = a.z + rz;
            velocities[i*3+0] = rx * 0.5;
            velocities[i*3+1] = 1.2 + Math.random()*1.4;
            velocities[i*3+2] = rz * 0.5;
            life[i] = Math.random() * 0.8;
          }
          const geom = new THREE.BufferGeometry();
          geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
          geom.setAttribute('aVelocity', new THREE.BufferAttribute(velocities, 3));
          geom.setAttribute('aLife', new THREE.BufferAttribute(life, 1));
          const spriteTex = options.particleTexture || null;
          const matP = new THREE.PointsMaterial({ size: Math.max(0.06, Math.min(0.18, drop*0.06)), color: 0xddeeff, transparent: true, opacity: 0.85, map: spriteTex, depthWrite: false });
          const points = new THREE.Points(geom, matP);
          points.frustumCulled = false;
          scene.add(points);
          createdItem.particles = { points, geom, velocities, life, maxP };
        }catch(e){ console.warn('waterfall particle init failed', e); }
        // optional positional audio if listener and soundUrl provided
        try{
          if(options.listener && options.soundUrl && typeof THREE !== 'undefined'){
            const listener = options.listener;
            const audio = new THREE.PositionalAudio(listener);
            const loader = new THREE.AudioLoader();
            loader.load(options.soundUrl, (buffer)=>{ audio.setBuffer(buffer); audio.setRefDistance(6); audio.setLoop(true); audio.setVolume(0.6); try{ audio.play(); }catch(e){} });
            obj.add(audio);
            createdItem.audio = audio;
          }
        }catch(e){ console.warn('waterfall audio failed', e); }
        created.push(createdItem);
      }catch(e){ console.warn('spawnWaterfalls error', e); }
    }
  }
  // store created waterfalls for update loop
  if(created && created.length) _waterfalls.push(...created);
  return created;
}

// small polyfill for deterministic randomness if user included seedrandom lib
// (not required)

