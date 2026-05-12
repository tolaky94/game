import * as THREE from 'three';
import * as CANNON from 'cannon-es';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { initWaterFeatures, updateWaterFeatures, spawnWaterfalls } from './terrain_features.js';
import { loadTileset, createTilemap, createInstancedTilemap, generateRandomMap, generateTilemapFromWater } from './tilemap_renderer.js';
import { createFixedMap, applyFixedMap } from './fixed_map.js';

// Cấu trúc đơn giản: scene + physics + player + ngày/đêm + quái vật + xây dựng
const canvas = document.createElement('canvas');
document.body.appendChild(canvas);
const renderer = new THREE.WebGLRenderer({canvas, antialias:true});
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
// enable shadows
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87ceeb);

const camera = new THREE.PerspectiveCamera(50, window.innerWidth/window.innerHeight, 0.1, 1000);
// Camera tilt configuration: 45 degrees from horizontal (downwards) and higher distance
const CAMERA_TILT_DEG = 45;
const CAMERA_TILT_RAD = CAMERA_TILT_DEG * Math.PI / 180;
const CAMERA_DISTANCE = 28; // increased distance for higher/chéo view
// initial camera position using tilt
const initY = CAMERA_DISTANCE * Math.sin(CAMERA_TILT_RAD);
const initZ = CAMERA_DISTANCE * Math.cos(CAMERA_TILT_RAD);
camera.position.set(0, initY, initZ);
camera.lookAt(0,1,0);

const dirLight = new THREE.DirectionalLight(0xffffff, 1);
dirLight.position.set(5,10,5);
dirLight.castShadow = true;
dirLight.shadow.mapSize.set(1024, 1024);
dirLight.shadow.camera.near = 0.5;
dirLight.shadow.camera.far = 80;
dirLight.shadow.bias = -0.0005;
dirLight.shadow.radius = 2;
scene.add(dirLight);
const amb = new THREE.AmbientLight(0xffffff, 0.2);
scene.add(amb);

// Player torch (hand-held) — follows camera
const torch = new THREE.PointLight(0xffe9c0, 0, 14);
torch.castShadow = false;
scene.add(torch);
const torchVisual = new THREE.Mesh(new THREE.SphereGeometry(0.06,8,8), new THREE.MeshBasicMaterial({color:0xffd7a6}));
torchVisual.visible = false; scene.add(torchVisual);
let torchOn = true; // default on so player can see at night
let torchFuel = 0; // seconds of fuel remaining
function updateTorch(now){
  if(!isNight){ torch.intensity = 0; torchVisual.visible = false; return; }
  if(!torchOn){ torch.intensity = 0; torchVisual.visible = false; return; }
  if(torchFuel <= 0){ torchOn = false; torchFuel = 0; torchVisual.visible = false; torch.intensity = 0; return; }
  const base = 1.4;
  const flick = 0.25 * Math.sin((now||performance.now()/1000) * 10);
  // scale intensity by remaining fuel (fade when low)
  const fuelFactor = Math.max(0.25, Math.min(1, torchFuel / 60));
  torch.intensity = Math.max(0, (base + flick) * fuelFactor);
  torchVisual.visible = true;
}

// Physics
const world = new CANNON.World({gravity: new CANNON.Vec3(0,-9.82,0)});
world.broadphase = new CANNON.NaiveBroadphase();

// Terrain (procedural heightmap) — visual + physics heightfield
const terrain = {};
const TERRAIN_WIDTH = 200;
const TERRAIN_DEPTH = 200;
const TERRAIN_SEG_X = 128; // subdivisions
const TERRAIN_SEG_Z = 128;
const terrainMat = new THREE.MeshStandardMaterial({color:0x228b22, flatShading:false});

function generateHeightMatrix(nx = TERRAIN_SEG_Z+1, nz = TERRAIN_SEG_X+1, width = TERRAIN_WIDTH, depth = TERRAIN_DEPTH){
  const rows = nz; const cols = nx; // matrix rows x cols
  const mat = new Array(rows);
  for(let i=0;i<rows;i++){ mat[i] = new Array(cols).fill(0); }
  for(let iz=0; iz<rows; iz++){
    for(let ix=0; ix<cols; ix++){
      const x = (ix/(cols-1) - 0.5) * width;
      const z = (iz/(rows-1) - 0.5) * depth;
      // layered sin/cos + jitter to simulate terrain
      let h = 0;
      h += Math.sin(x * 0.02) * 3.0;
      h += Math.cos(z * 0.015) * 2.0;
      h += Math.sin((x+z) * 0.01) * 1.5;
      h += (Math.sin(x*0.1) * Math.cos(z*0.1)) * 1.2;
      h += (Math.random()-0.5) * 0.8;
      mat[iz][ix] = h * 0.8; // scale down
    }
  }
  // normalize so minimum height is zero (avoid negative sink issues)
  let minH = Infinity;
  for(let iz=0; iz<rows; iz++) for(let ix=0; ix<cols; ix++) if(mat[iz][ix] < minH) minH = mat[iz][ix];
  if(isFinite(minH)){
    for(let iz=0; iz<rows; iz++) for(let ix=0; ix<cols; ix++) mat[iz][ix] = mat[iz][ix] - minH;
  }
  // simple smoothing passes
  for(let pass=0; pass<2; pass++){
    const copy = mat.map(r=>r.slice());
    for(let iz=1; iz<rows-1; iz++){
      for(let ix=1; ix<cols-1; ix++){
        copy[iz][ix] = (mat[iz][ix] + mat[iz-1][ix] + mat[iz+1][ix] + mat[iz][ix-1] + mat[iz][ix+1]) / 5;
      }
    }
    for(let iz=1; iz<rows-1; iz++) for(let ix=1; ix<cols-1; ix++) mat[iz][ix] = copy[iz][ix];
  }
  return mat;
}

function buildTerrain(){
  const width = TERRAIN_WIDTH, depth = TERRAIN_DEPTH;
  const segX = TERRAIN_SEG_X, segZ = TERRAIN_SEG_Z;
  const geo = new THREE.PlaneGeometry(width, depth, segX, segZ);
  const heightMat = generateHeightMatrix(segX+1, segZ+1, width, depth);
  // apply heights to geometry (modify position.z then rotate)
  const pos = geo.attributes.position;
  let idx = 0;
  for(let iz=0; iz<=segZ; iz++){
    for(let ix=0; ix<=segX; ix++){
      const h = heightMat[iz][ix];
      pos.setZ(idx, h);
      idx++;
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, terrainMat);
  mesh.rotateX(-Math.PI/2);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // create physics heightfield
  const elementSizeX = width / segX;
  const matrix = heightMat;
  const hfShape = new CANNON.Heightfield(matrix, {elementSize: elementSizeX});
  const hfBody = new CANNON.Body({mass:0});
  hfBody.addShape(hfShape);
  // position the heightfield so that its corner aligns with plane
  hfBody.position.set(-width/2, 0, -depth/2);
  hfBody.quaternion.setFromEuler(-Math.PI/2, 0, 0);
  world.addBody(hfBody);

  // keep reference so external features can rebuild the heightfield when carving rivers
  terrain.hfBody = hfBody;

  terrain.mesh = mesh;
  terrain.matrix = matrix;
  terrain.width = width; terrain.depth = depth;
  terrain.segX = segX; terrain.segZ = segZ;
  terrain.elementSize = elementSizeX;
  return terrain;
}

function getHeightAt(x, z){
  if(!terrain.matrix) return 0;
  const halfW = terrain.width/2, halfD = terrain.depth/2;
  const localX = x + halfW; const localZ = z + halfD;
  const ix = localX / terrain.elementSize; const iz = localZ / terrain.elementSize;
  const i0 = Math.floor(ix); const j0 = Math.floor(iz);
  const cols = terrain.segX+1; const rows = terrain.segZ+1;
  if(i0 < 0 || j0 < 0 || i0 >= cols-1 || j0 >= rows-1) return 0;
  const tx = ix - i0; const tz = iz - j0;
  const h00 = terrain.matrix[j0][i0];
  const h10 = terrain.matrix[j0][i0+1];
  const h01 = terrain.matrix[j0+1][i0];
  const h11 = terrain.matrix[j0+1][i0+1];
  // bilinear interpolation
  const h0 = h00*(1-tx) + h10*tx;
  const h1 = h01*(1-tx) + h11*tx;
  return h0*(1-tz) + h1*tz;
}

const builtTerrain = buildTerrain();
// apply a fixed map and then initialize water/river/pond features
try{
  const fixed = createFixedMap(terrain);
  const applied = applyFixedMap(terrain, world, fixed);
  const waterFeatures = initWaterFeatures(scene, terrain, world, { seed: 12345, riverWidth: 4, waterLevelOffset: 0.02 });
  // expose waterFeatures to outer scope by reassigning below via hoisting
  window.__waterFeaturesApplied = applied;
  // assign to variable in outer scope: (we'll set a local later if needed)
  var _waterFeaturesLocal = waterFeatures;
}catch(e){
  console.warn('fixed map apply failed, falling back to procedural water features', e);
  var _waterFeaturesLocal = initWaterFeatures(scene, terrain, world, { seed: 12345, riverWidth: 4, waterLevelOffset: 0.02 });
}

// Try to load tileset atlas (place your tileset at /src/assets/tiles/tileset.png)
let _tilesetGlobal = null;
let _waterfallPrefabGlobal = null;

function trySpawnWaterfallsWithOverlay(){
  if(!_waterfallPrefabGlobal) return;
  // compute overlay index automatically: pick middle row, last column
  if(!_tilesetGlobal){
    // spawn without overlay
    try{ const created = spawnWaterfalls(scene, terrain, _waterFeaturesLocal.path, _waterfallPrefabGlobal, { dropThreshold: 1.2, listener: _audioListener, soundUrl: '/src/assets/sounds/waterfall.ogg' }); console.log('spawned waterfalls (no overlay):', created.length); }catch(e){}
    return;
  }
  const tileset = _tilesetGlobal;
  const tileCount = Math.max(1, tileset.cols * tileset.rows);
  const overlayCol = Math.max(0, tileset.cols - 1);
  const overlayRow = Math.floor(tileset.rows/2);
  const overlayIndex = overlayRow * tileset.cols + overlayCol;
  try{ const created = spawnWaterfalls(scene, terrain, _waterFeaturesLocal.path, _waterfallPrefabGlobal, { dropThreshold: 1.2, tileset, overlayTile: overlayIndex, listener: _audioListener, soundUrl: '/src/assets/sounds/waterfall.ogg' }); console.log('spawned waterfalls with overlay:', created.length); }catch(e){ console.warn('spawn waterfalls overlay failed', e); }
}

loadTileset('/src/assets/tiles/tileset.png', 128, 128).then((tileset)=>{
  _tilesetGlobal = tileset;
  // create tilemap grid that covers terrain using worldTileSize
  const worldTileSize = 2.0;
  const cols = Math.max(8, Math.floor(terrain.width / worldTileSize));
  const rows = Math.max(8, Math.floor(terrain.depth / worldTileSize));
  const tileCount = Math.max(1, tileset.cols * tileset.rows);
  // choose default indices: water = last, shore = last-1, land = 0
  const defaultOpts = { waterIndex: Math.max(0, tileCount-1), shoreIndex: Math.max(0, tileCount-2), landIndex: 0, riverWidth: 4 };
  const map = generateTilemapFromWater(tileset, terrain, _waterFeaturesLocal, rows, cols, worldTileSize, defaultOpts);
  try{ createInstancedTilemap(scene, tileset, map, worldTileSize, terrain); console.log('Instanced tilemap (with shoreline) created'); }catch(e){ console.warn('createInstancedTilemap failed', e); }
  // if waterfall prefab already loaded, spawn overlays
  trySpawnWaterfallsWithOverlay();
}).catch((err)=>{ console.warn('Tileset load failed (place tileset at /src/assets/tiles/tileset.png):', err); });


const groundMesh = builtTerrain.mesh;
const groundBody = null; // physics handled by heightfield body stored in world

// Environment: trees and rocks (static primitives)
const envObjects = [];
function spawnEnvironment(treeCount=40, rockCount=30){
  const treeTrunkMat = new THREE.MeshStandardMaterial({color:0x6b4226});
  const treeLeafMat = new THREE.MeshStandardMaterial({color:0x2e8b57});
  const rockMat = new THREE.MeshStandardMaterial({color:0x777777});

  function randPos(min=-80,max=80){
    return Math.random()*(max-min)+min;
  }

  for(let i=0;i<treeCount;i++){
    const x = randPos(); const z = randPos();
    if(Math.hypot(x, z) < 8) continue; // keep center clear
    let g = null;
    let trunkH = 1.6 + Math.random()*0.6;
    const groundY = (typeof getHeightAt === 'function') ? getHeightAt(x, z) : 0;
    if(treePrefab){
      try{
        g = treePrefab.clone(true);
        // random scale and rotation for variety
        const sx = 0.8 + Math.random()*0.8; const sz = sx; const sy = 0.9 + Math.random()*0.9;
        g.scale.set(sx, sy, sz);
        g.rotation.y = Math.random()*Math.PI*2;
        // place so base touches ground
        g.position.set(x, groundY - treePrefabBaseOffset * sy, z);
        g.userData = g.userData || {};
        g.userData.isPrefabTree = true;
        scene.add(g);
      }catch(e){ g = null; }
    }
    if(!g){
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.22,0.28, trunkH, 8), treeTrunkMat);
      trunk.position.y = trunkH/2;
      trunk.castShadow = true; trunk.receiveShadow = true;
      const leafH = 1.4 + Math.random()*0.8;
      const leaf = new THREE.Mesh(new THREE.ConeGeometry(0.9, leafH, 8), treeLeafMat);
      leaf.castShadow = true; leaf.receiveShadow = true;
      leaf.position.y = trunk.position.y + trunkH/2 + leafH/2 - 0.2;
      g = new THREE.Group();
      g.add(trunk); g.add(leaf);
      // randomize primitive scale and rotation for variety
      const sx = 0.9 + (Math.random()-0.5)*0.4; const sz = sx; const sy = 0.9 + (Math.random()-0.5)*0.6;
      g.scale.set(sx, sy, sz);
      g.rotation.y = Math.random()*Math.PI*2;
      // adjust trunkH to account for vertical scale so physics matches visual
      trunkH = trunkH * sy;
      g.position.set(x, groundY, z);
      g.userData = g.userData || {};
      g.userData.isPrimitiveTree = true;
      scene.add(g);
    }
    // Approximate physics with a box for trunk (use prefab size when available, otherwise trunkH)
    let body = null;
    if(treePrefab && g && g.userData && g.userData.isPrefabTree){
      try{
        // read scale from object
        const sx = g.scale.x || 1; const sy = g.scale.y || 1; const sz = g.scale.z || sx;
        const halfX = Math.max(0.3, (treePrefabSize.x * sx) / 2);
        const halfH = Math.max(0.4, (treePrefabSize.y * sy) / 2);
        const halfZ = Math.max(0.3, (treePrefabSize.z * sz) / 2);
        body = new CANNON.Body({mass:0, shape: new CANNON.Box(new CANNON.Vec3(halfX, halfH, halfZ)), position: new CANNON.Vec3(x, groundY + halfH, z)});
      }catch(e){ body = null; }
    }
    if(!body){
      const halfH = trunkH/2;
      body = new CANNON.Body({mass:0, shape: new CANNON.Box(new CANNON.Vec3(0.4, halfH, 0.4)), position: new CANNON.Vec3(x, groundY + halfH, z)});
    }
    world.addBody(body);
    envObjects.push({mesh:g, body, type:'tree', hp: 40});
  }

  for(let i=0;i<rockCount;i++){
    const x = randPos(); const z = randPos();
    if(Math.hypot(x, z) < 6) continue;
    const groundY = (typeof getHeightAt === 'function') ? getHeightAt(x, z) : 0;
    let mesh = null;
    let body = null;
    if(rockPrefab){
      try{
        mesh = rockPrefab.clone(true);
        // stronger variation: small/medium/large
        const s = 0.7 + Math.random()*1.0; // 0.7..1.7
        mesh.scale.setScalar(s);
        mesh.rotation.y = Math.random()*Math.PI*2;
        mesh.position.set(x, groundY - rockPrefabBaseOffset * s, z);
        mesh.userData = mesh.userData || {};
        mesh.userData.isPrefabRock = true;
        mesh.traverse(c=>{ if(c.isMesh){ c.castShadow = true; c.receiveShadow = true; } });
        scene.add(mesh);
        const radius = Math.max(0.15, Math.max(rockPrefabSize.x, rockPrefabSize.z) * s / 2);
        body = new CANNON.Body({mass:0, shape:new CANNON.Sphere(radius), position: new CANNON.Vec3(x, groundY + radius, z)});
      }catch(e){ mesh = null; }
    }
    if(!mesh){
      const baseR = 0.6 + Math.random()*1.4;
      const variation = 0.7 + Math.random()*1.0; // 0.7..1.7
      const r = baseR * variation;
      const rockGeo = new THREE.IcosahedronGeometry(r, 0);
      mesh = new THREE.Mesh(rockGeo, rockMat);
      mesh.position.set(x, groundY + r*0.5, z);
      mesh.scale.setScalar(1);
      // random rotation for variety
      mesh.rotation.y = Math.random()*Math.PI*2;
      mesh.castShadow = true; mesh.receiveShadow = true;
      mesh.userData = mesh.userData || {};
      mesh.userData.isPrimitiveRock = true;
      scene.add(mesh);
      body = new CANNON.Body({mass:0, shape: new CANNON.Sphere(r*0.9), position: new CANNON.Vec3(x, groundY + r*0.5, z)});
    }
    world.addBody(body);
    envObjects.push({mesh, body, type:'rock', hp: 60});
  }
}


// Player
const playerGeo = new THREE.BoxGeometry(1,2,1);
const playerMat = new THREE.MeshStandardMaterial({color:0xffcc66});
const playerMesh = new THREE.Mesh(playerGeo, playerMat);
playerMesh.position.set(0,1,0);
scene.add(playerMesh);
playerMesh.castShadow = true;
playerMesh.receiveShadow = true;
const playerBody = new CANNON.Body({mass:1, shape:new CANNON.Box(new CANNON.Vec3(0.5,1,0.5)), position: new CANNON.Vec3(0,1,0)});
world.addBody(playerBody);
// place player on terrain
try{
  const startY = (typeof getHeightAt === 'function') ? getHeightAt(0,0) : 0;
  const safeY = startY + 1.1;
  playerMesh.position.y = safeY;
  playerBody.position.set(0, safeY, 0);
}catch(e){}

// Optional: replace placeholder player with GLTF model if available
let playerModel = null;
let playerMixer = null;
const gltfLoader = new GLTFLoader();
let playerActions = {};
let currentActionName = null;
let preferredIdleName = null;
// preload tree GLB (environment)
let treePrefab = null;
let treePrefabBaseOffset = 0;
let treePrefabBBox = null;
let treePrefabSize = {x:1,y:1,z:1};
// rock prefab
let rockPrefab = null;
let rockPrefabBaseOffset = 0;
let rockPrefabSize = {x:1,y:1,z:1};
gltfLoader.load('/src/assets/models/envirement/normal_tree.glb', (g)=>{
  try{
    treePrefab = g.scene;
    treePrefab.traverse(c=>{ if(c.isMesh){ c.castShadow = true; c.receiveShadow = true; } });
    treePrefab.scale.setScalar(1);
    // compute bounding box to place base at y=0
    try{
      const box = new THREE.Box3().setFromObject(treePrefab);
      treePrefabBBox = box.clone();
      treePrefabSize = { x: (box.max.x - box.min.x) || 1, y: (box.max.y - box.min.y) || 1, z: (box.max.z - box.min.z) || 1 };
      treePrefabBaseOffset = box.min.y || 0;
      console.log('tree prefab loaded:', treePrefab, 'baseOffset=', treePrefabBaseOffset, 'size=', treePrefabSize, 'bbox=', box.min, box.max);
    }catch(e){ console.log('tree prefab loaded (bbox failed):', treePrefab); }
    // replace existing primitive trees with prefab clones
    try{
      envObjects.forEach((obj)=>{
        if(obj.type === 'tree' && obj.mesh && obj.mesh.userData && obj.mesh.userData.isPrimitiveTree){
            const pos = obj.mesh.position && obj.mesh.position.clone ? obj.mesh.position.clone() : new THREE.Vector3(obj.body.position.x, 0, obj.body.position.z);
            const groundY = (typeof getHeightAt === 'function') ? getHeightAt(pos.x, pos.z) : 0;
          // hide old primitive
          try{ obj.mesh.visible = false; scene.remove(obj.mesh); }catch(e){}
          const nc = treePrefab.clone(true);
          // randomize scale/rotation for natural look
          const sx = 0.8 + Math.random()*0.8; const sz = sx; const sy = 0.9 + Math.random()*0.9;
          nc.scale.set(sx, sy, sz);
          nc.rotation.y = Math.random()*Math.PI*2;
            nc.position.set(pos.x, groundY - treePrefabBaseOffset * sy, pos.z);
          nc.userData = nc.userData || {};
          nc.userData.isPrefabTree = true;
          scene.add(nc);
          obj.mesh = nc;
          // try to adjust physics body to approximate prefab size
          try{
            const halfH = Math.max(0.4, (treePrefabSize.y * sy) / 2);
            const halfX = Math.max(0.3, (treePrefabSize.x * sx) / 2);
            const halfZ = Math.max(0.3, (treePrefabSize.z * sz) / 2);
            // replace body shape by setting new shape (best-effort)
            obj.body.shapes = [];
            obj.body.addShape(new CANNON.Box(new CANNON.Vec3(halfX, halfH, halfZ)));
              obj.body.position.set(pos.x, groundY + halfH, pos.z);
          }catch(e){}
        }
      });
    }catch(e){ console.warn('replace primitive trees failed', e); }
  }catch(e){ console.warn('failed to load tree prefab', e); }
}, undefined, ()=>{ /* ignore errors */ });

gltfLoader.load('/src/assets/models/envirement/rock.glb', (g)=>{
  try{
    rockPrefab = g.scene;
    rockPrefab.traverse(c=>{ if(c.isMesh){ c.castShadow = true; c.receiveShadow = true; } });
    rockPrefab.scale.setScalar(1);
    try{
      const box = new THREE.Box3().setFromObject(rockPrefab);
      rockPrefabSize = { x: (box.max.x - box.min.x) || 1, y: (box.max.y - box.min.y) || 1, z: (box.max.z - box.min.z) || 1 };
      rockPrefabBaseOffset = box.min.y || 0;
      console.log('rock prefab loaded size=', rockPrefabSize, 'baseOffset=', rockPrefabBaseOffset);
    }catch(e){ console.log('rock prefab loaded (bbox failed)'); }
    // replace existing primitive rocks
    try{
      envObjects.forEach((obj)=>{
        if(obj.type === 'rock' && obj.mesh && obj.mesh.userData && obj.mesh.userData.isPrimitiveRock){
          const pos = obj.mesh.position && obj.mesh.position.clone ? obj.mesh.position.clone() : new THREE.Vector3(obj.body.position.x, 0, obj.body.position.z);
          const groundY = (typeof getHeightAt === 'function') ? getHeightAt(pos.x, pos.z) : 0;
          try{ obj.mesh.visible = false; scene.remove(obj.mesh); }catch(e){}
          const nc = rockPrefab.clone(true);
          const s = 0.8 + Math.random()*0.8; nc.scale.setScalar(s);
          nc.rotation.y = Math.random()*Math.PI*2;
          nc.position.set(pos.x, groundY - rockPrefabBaseOffset * s, pos.z);
          nc.userData = nc.userData || {}; nc.userData.isPrefabRock = true;
          nc.traverse(c=>{ if(c.isMesh){ c.castShadow = true; c.receiveShadow = true; } });
          scene.add(nc);
          obj.mesh = nc;
          // adjust physics
          try{
            const halfX = Math.max(0.2, (rockPrefabSize.x * s) / 2);
            const halfH = Math.max(0.2, (rockPrefabSize.y * s) / 2);
            const halfZ = Math.max(0.2, (rockPrefabSize.z * s) / 2);
            obj.body.shapes = [];
            obj.body.addShape(new CANNON.Box(new CANNON.Vec3(halfX, halfH, halfZ)));
            obj.body.position.set(pos.x, groundY + halfH, pos.z);
          }catch(e){}
        }
      });
    }catch(e){ console.warn('replace primitive rocks failed', e); }
  }catch(e){ console.warn('failed to load rock prefab', e); }
}, undefined, ()=>{ /* ignore errors */ });
// load model from project assets (Vite serves /src/...)
gltfLoader.load('/src/assets/models/characters/main.glb', (gltf)=>{
  try{
    playerModel = gltf.scene;
    playerModel.scale.setScalar(1);
    playerModel.traverse((c)=>{ if(c.isMesh){ c.castShadow = true; c.receiveShadow = true; } });
    playerMesh.visible = false;
    scene.add(playerModel);
    // animation setup: create mixer and actions map
    if(gltf.animations && gltf.animations.length){
      playerMixer = new THREE.AnimationMixer(playerModel);
      // normalize clip names and register actions
      gltf.animations.forEach((clip)=>{
        const keyRaw = (clip.name || 'clip').toString();
        const key = keyRaw.toLowerCase().replace(/\s+/g,'');
        const act = playerMixer.clipAction(clip);
        playerActions[key] = act;
        // detect preferred idle named "idle3" or similar
        const kn = key;
        if(!preferredIdleName && /idle.*3/.test(kn)) preferredIdleName = key;
        if(!preferredIdleName && kn === 'idle3') preferredIdleName = key;
      });
      // fallback: pick first clip as default idle
      if(!preferredIdleName){ const firstKey = Object.keys(playerActions)[0]; preferredIdleName = firstKey; }
      // helper to crossfade
      function fadeToAction(name, dur=0.2){
        if(!playerActions[name]) return;
        if(currentActionName === name) return;
        const next = playerActions[name];
        next.reset().play();
        if(currentActionName && playerActions[currentActionName]){
          const prev = playerActions[currentActionName];
          prev.crossFadeTo(next, dur, false);
        }
        currentActionName = name;
      }
      // start with preferred idle
      fadeToAction(preferredIdleName, 0.01);
      // expose fade helper for animate loop by attaching to mixer object
      playerMixer._fadeToAction = fadeToAction;
    }
  }catch(e){ console.warn('Failed to attach player model', e); }
}, undefined, (err)=>{ /* ignore load errors silently */ });

// now that gltfLoader exists, load waterfall GLB and spawn at detected waterfall sites
// create audio listener for positional waterfall sounds
const _audioListener = new THREE.AudioListener();
camera.add(_audioListener);

gltfLoader.load('/src/assets/models/envirement/waterfall.glb', (g)=>{
  try{
    _waterfallPrefabGlobal = g.scene;
    // spawn default waterfalls (with overlay if tileset already loaded)
    trySpawnWaterfallsWithOverlay();
    // ensure at least one visible test waterfall near player start for quick inspection (no overlay needed)
    try{
      const startPath = [ { x: 0, z: 8 }, { x: 0, z: 2 } ];
      const testCreated = spawnWaterfalls(scene, terrain, startPath, g.scene, { dropThreshold: 0.2, listener: _audioListener, soundUrl: '/src/assets/sounds/waterfall.ogg' });
      if(testCreated && testCreated.length) console.log('spawned test waterfall near start:', testCreated.length);
    }catch(e){ /* ignore test waterfall errors */ }
  }catch(e){ console.warn('waterfall spawn failed', e); }
}, undefined, (err)=>{ /* ignore load errors */ });

// Simple inventory (per-resource), health and base objects
let inventory = { wood: 0, stone: 0 };
let health = 100;
const inventoryLabel = document.getElementById('inventory');
const healthLabel = document.getElementById('health');
function inventoryTotal(){ return (inventory.wood||0) + (inventory.stone||0); }
function consumeAny(amount){
  let need = amount;
  const takeWood = Math.min(inventory.wood, need);
  inventory.wood -= takeWood; need -= takeWood;
  if(need>0){ const takeStone = Math.min(inventory.stone, need); inventory.stone -= takeStone; need -= takeStone; }
  return amount - need;
}
function updateInventory(){ inventoryLabel.textContent = `Gỗ: ${inventory.wood} · Đá: ${inventory.stone}` }
function updateHealth(){ healthLabel.textContent = `Máu: ${Math.max(0,Math.floor(health))}` }
updateInventory(); updateHealth();

// Day/night
let time = 0; // seconds
const dayDuration = 60; // 60s cycle for demo
const dayNightLabel = document.getElementById('dayNight');
function updateDayNight(dt){ time += dt; const phase = (time % dayDuration) / dayDuration; // 0..1
  if(phase < 0.6){ // day
    scene.background.set(0x87ceeb);
    dirLight.intensity = 1.0;
    amb.intensity = 0.25;
    dayNightLabel.textContent = 'Ngày';
    isNight = false;
  } else { // night
    scene.background.set(0x051025);
    dirLight.intensity = 0.2;
    amb.intensity = 0.05;
    dayNightLabel.textContent = 'Đêm';
    isNight = true;
  }
}
let isNight = false;

// Monsters
const monsters = [];
// Temporary structures (boxes) placed by player
const structures = [];
// Campfires that repel monsters (indestructible)
const campfires = [];
function spawnMonster(){
  const mGeo = new THREE.SphereGeometry(0.6,12,12);
  const mMat = new THREE.MeshStandardMaterial({color:0x662200});
  const mMesh = new THREE.Mesh(mGeo, mMat);
  const x = (Math.random()-0.5)*40; const z = (Math.random()-0.5)*40;
  mMesh.position.set(x,0.6,z);
  mMesh.castShadow = true;
  mMesh.receiveShadow = true;
  scene.add(mMesh);
  const mBody = new CANNON.Body({mass:1, shape: new CANNON.Sphere(0.6), position: new CANNON.Vec3(x,0.6,z)});
  world.addBody(mBody);
  monsters.push({mesh:mMesh, body:mBody, hp:30, wanderTimer: Math.random()*2});
}
// Simple AI: wander in day, seek & attack player or structures at night
function removeStructure(obj){
  try{ scene.remove(obj.mesh); }catch(e){}
  try{ world.removeBody(obj.body); }catch(e){}
  // remove UI if present
  try{ if(obj.ui && obj.ui.wrap && obj.ui.wrap.parentNode) obj.ui.wrap.parentNode.removeChild(obj.ui.wrap); }catch(e){}
  const idx = structures.indexOf(obj);
  if(idx>=0) structures.splice(idx,1);
}

function updateMonsters(dt){
  // day: wander slowly
  if(!isNight){
    monsters.forEach(m=>{
      m.wanderTimer = (m.wanderTimer||0) + dt;
      if(m.wanderTimer > 2){
        m.wanderTimer = 0;
        const ang = Math.random()*Math.PI*2;
        const sp = 0.4 + Math.random()*0.6;
        m.body.velocity.x = Math.cos(ang)*sp;
        m.body.velocity.z = Math.sin(ang)*sp;
      }
      m.mesh.position.copy(m.body.position);
    });
    return;
  }

  // night: spawn more often
  if(monsters.length < 6 && Math.random() < 0.02) spawnMonster();

  // group alert if any close to player
  const groupAlert = monsters.some(m=>{
    const dx = playerBody.position.x - m.body.position.x; const dz = playerBody.position.z - m.body.position.z;
    return Math.hypot(dx,dz) < 6;
  });

  monsters.forEach(m=>{
    // campfire/world-torch repel: if monster is inside effect radius, move away and skip attacks
    let nearestCamp = null; let campDist = Infinity;
    campfires.forEach(c=>{ const dx = c.pos.x - m.body.position.x; const dz = c.pos.z - m.body.position.z; const d = Math.hypot(dx,dz); if(d < campDist){ campDist = d; nearestCamp = { pos: c.pos, effectRadius: c.effectRadius }; }});
    // include world-placed torches (smaller radius)
    worldTorches.forEach(w=>{
      const px = w.post.position.x; const pz = w.post.position.z;
      const dx = px - m.body.position.x; const dz = pz - m.body.position.z; const d = Math.hypot(dx,dz);
      if(d < campDist){ campDist = d; nearestCamp = { pos: { x: px, z: pz }, effectRadius: w.effectRadius || 4 }; }
    });
    if(nearestCamp && campDist < nearestCamp.effectRadius){
      // retreat from campfire/torch
      const rx = m.body.position.x - nearestCamp.pos.x;
      const rz = m.body.position.z - nearestCamp.pos.z;
      const rlen = Math.hypot(rx,rz) || 1;
      m.body.velocity.x = (rx/rlen) * 3.0;
      m.body.velocity.z = (rz/rlen) * 3.0;
      m.mesh.position.copy(m.body.position);
      return; // skip further AI (they avoid the light)
    }
    // find nearest structure
    let target = null; let tDist = Infinity;
    structures.forEach(s=>{ const dx = s.body.position.x - m.body.position.x; const dz = s.body.position.z - m.body.position.z; const d = Math.hypot(dx,dz); if(d < tDist){ tDist = d; target = {type:'structure', obj:s, dist:d}; }});
    const pdx = playerBody.position.x - m.body.position.x; const pdz = playerBody.position.z - m.body.position.z; const pdist = Math.hypot(pdx,pdz);
    if(!target || pdist < tDist){ target = {type:'player', dist:pdist}; }

    const speed = groupAlert ? 3.0 : 2.0;

    if(target.type === 'structure'){
      const dirx = target.obj.body.position.x - m.body.position.x;
      const dirz = target.obj.body.position.z - m.body.position.z;
      const len = Math.hypot(dirx,dirz) || 1;
      m.body.velocity.x = (dirx/len) * speed;
      m.body.velocity.z = (dirz/len) * speed;
      // attack structure when close
      if(target.dist < 1.6){
        target.obj.hp -= 12 * dt; // damage per second
        if(target.obj.hp <= 0){ removeStructure(target.obj); }
      }
    } else {
      const dirx = playerBody.position.x - m.body.position.x;
      const dirz = playerBody.position.z - m.body.position.z;
      const len = Math.hypot(dirx,dirz) || 1;
      m.body.velocity.x = (dirx/len) * speed;
      m.body.velocity.z = (dirz/len) * speed;
      if(target.dist < 1.6){
        // damage player
        health -= 18 * dt;
        updateHealth();
      }
    }

    m.mesh.position.copy(m.body.position);
  });
}

// Visual updates (pulse campfire rings)
function updateCampfireVisuals(now){
  campfires.forEach(c=>{
    if(c.ring){
      const s = 1 + 0.05 * Math.sin(now * 3 + c.pos.x + c.pos.z);
      c.ring.scale.setScalar(s);
      // slight flicker in opacity
      c.ring.material.opacity = 0.10 + 0.03 * Math.sin(now * 6 + c.pos.x);
    }
    if(c.light){
      c.light.intensity = (c.central ? 2.0 : 1.0) + 0.25 * Math.sin(now * 5 + c.pos.z);
    }
    if(c.surround){
      // soft pulse for surround light
      c.surround.intensity = (c.central ? 0.6 : 0.25) + 0.08 * Math.sin(now * 2.5 + c.pos.x);
    }
  });
}

// Update overlay positions and HP widths for structures
const _tmpV = new THREE.Vector3();
function updateStructureUI(){
  structures.forEach(s=>{
    if(!s.ui) return;
    _tmpV.set(s.mesh.position.x, s.mesh.position.y + 1.6, s.mesh.position.z);
    _tmpV.project(camera);
    const x = ( _tmpV.x * 0.5 + 0.5 ) * window.innerWidth;
    const y = ( -_tmpV.y * 0.5 + 0.5 ) * window.innerHeight;
    s.ui.wrap.style.transform = `translate(${x - 40}px, ${y - 24}px)`;
    const pct = Math.max(0, Math.min(1, s.hp / 100));
    s.ui.fill.style.width = `${Math.floor(pct*100)}%`;
    s.ui.label.textContent = `${Math.floor(s.hp)}`;
    // hide if behind camera
    const visible = _tmpV.z < 1;
    s.ui.wrap.style.display = visible ? 'block' : 'none';
  });
}

// Build system: place box where player points (touch) if has inventory
const buildBtn = document.getElementById('buildBtn');
let canBuild = true;
buildBtn.addEventListener('click', ()=>{ if(inventoryTotal()>0 && canBuild){ placeStructure(); consumeAny(1); updateInventory(); canBuild=false; setTimeout(()=>canBuild=true,500); }});
function placeStructure(){
  const boxGeo = new THREE.BoxGeometry(2,2,2);
  const boxMat = new THREE.MeshStandardMaterial({color:0x8b5a2b});
  const mesh = new THREE.Mesh(boxGeo, boxMat);
  mesh.position.set(playerMesh.position.x + 0,1,playerMesh.position.z - 3);
  scene.add(mesh);
  const body = new CANNON.Body({mass:0, shape: new CANNON.Box(new CANNON.Vec3(1,1,1)), position: new CANNON.Vec3(mesh.position.x,mesh.position.y,mesh.position.z)});
  world.addBody(body);
  const struct = {mesh, body, hp:100};
  structures.push(struct);
  // create DOM HP bar overlay
  try{
    const overlays = document.getElementById('overlays');
    if(overlays){
      const wrap = document.createElement('div'); wrap.className = 'hp-bar';
      const bg = document.createElement('div'); bg.className = 'hp-bg';
      const fill = document.createElement('div'); fill.className = 'hp-fill';
      bg.appendChild(fill);
      const label = document.createElement('div'); label.className='hp-label'; label.textContent = `${struct.hp}`;
      wrap.appendChild(bg); wrap.appendChild(label);
      overlays.appendChild(wrap);
      struct.ui = {wrap, fill, label};
    }
  }catch(e){ /* ignore DOM errors */ }
}

// Campfire placement: cost 2 inventory
const campBtn = document.getElementById('campBtn');
if(campBtn){
  campBtn.addEventListener('click', ()=>{
    if(inventoryTotal() >= 2){ placeCampfire(); consumeAny(2); updateInventory(); }
  });
}
function placeCampfire(){
  const geo = new THREE.CylinderGeometry(0.6,0.6,0.2,12);
  const mat = new THREE.MeshStandardMaterial({color:0xff7a33, emissive:0xff4d00, emissiveIntensity:0.8});
  const mesh = new THREE.Mesh(geo, mat);
  mesh.rotation.x = -Math.PI/2;
  const px = playerMesh.position.x; const pz = playerMesh.position.z - 3;
  const gy = (typeof getHeightAt === 'function') ? getHeightAt(px, pz) : 0;
  // lift slightly above ground to avoid clipping
  mesh.position.set(px, gy + 0.12, pz);
  scene.add(mesh);
  // light
  const light = new THREE.PointLight(0xffaa66, 1.2, 12);
  light.position.set(px, gy + 1.2, pz);
  scene.add(light);
  // surround light: larger radius, low intensity to make area glow
  const surround = new THREE.PointLight(0xffcf99, 0.25, 28);
  surround.position.set(px, gy + 1.0, pz);
  scene.add(surround);
  // visual radius: ring on ground
  const radius = 6;
  const ringGeo = new THREE.RingGeometry(radius * 0.9, radius, 32);
  const ringMat = new THREE.MeshBasicMaterial({color:0xffcc66, transparent:true, opacity:0.12, side: THREE.DoubleSide});
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = -Math.PI/2;
  ring.position.set(px, gy + 0.03, pz);
  scene.add(ring);

  const camp = {mesh, light, surround, ring, pos: {x: mesh.position.x, z: mesh.position.z}, effectRadius: radius, indestructible: true};
  campfires.push(camp);
}

// World-placed torches (from long-press menu)
const worldTorches = [];
function placeWorldTorch(pos){
  // pos: {x,z}
  const gy = (typeof getHeightAt === 'function') ? getHeightAt(pos.x, pos.z) : 0;
  const light = new THREE.PointLight(0xffe0b8, 1.6, 10);
  light.position.set(pos.x, gy + 1.6, pos.z);
  scene.add(light);
  const postGeo = new THREE.CylinderGeometry(0.06,0.06,0.8,8);
  const postMat = new THREE.MeshStandardMaterial({color:0x331a00});
  const post = new THREE.Mesh(postGeo, postMat);
  post.position.set(pos.x, gy + 0.5, pos.z);
  scene.add(post);
  const expire = performance.now()/1000 + 60; // 60s
  // small effect radius (smaller than campfires) but still repels monsters
  const effectRadius = 4;
  worldTorches.push({light, post, expire, effectRadius});
}

// long-press menu removed; use skill bar to place world torches

// Storage chests
const chests = [];
function placeChest(){
  // place a chest near the player (caller should handle resource cost)
  const geo = new THREE.BoxGeometry(1.2,1.0,1.0);
  const mat = new THREE.MeshStandardMaterial({color:0x553311});
  const mesh = new THREE.Mesh(geo, mat);
  const cx = playerMesh.position.x; const cz = playerMesh.position.z - 2.5;
  const cy = (typeof getHeightAt === 'function') ? getHeightAt(cx, cz) : 0;
  mesh.position.set(cx, cy + 0.5, cz);
  scene.add(mesh);
  const body = new CANNON.Body({mass:0, shape: new CANNON.Box(new CANNON.Vec3(0.6,0.5,0.5)), position: new CANNON.Vec3(mesh.position.x, mesh.position.y, mesh.position.z)});
  world.addBody(body);
  const chest = {mesh, body, stored: { wood: 0, stone: 0 }};
  chests.push(chest);
  return true;
}

function openChestUI(chest){
  let ui = document.getElementById('chestUI');
  if(!ui){
    ui = document.createElement('div'); ui.id = 'chestUI'; ui.className = 'chest-ui';
    ui.style.position = 'fixed'; ui.style.left = '50%'; ui.style.top = '50%'; ui.style.transform = 'translate(-50%,-50%)'; ui.style.background = 'rgba(20,20,20,0.95)'; ui.style.color = 'white'; ui.style.padding = '12px'; ui.style.borderRadius = '8px'; ui.style.zIndex = 9999; ui.style.minWidth = '220px';
    const title = document.createElement('div'); title.style.fontWeight='600'; title.style.marginBottom='8px'; title.textContent = 'Tủ đồ'; ui.appendChild(title);
    const info = document.createElement('div'); info.id = 'chestInfo'; info.style.marginBottom='8px'; ui.appendChild(info);
    const buttons = document.createElement('div'); buttons.style.display='flex'; buttons.style.gap='8px';
      const depW = document.createElement('button'); depW.textContent = 'Gửi Gỗ'; depW.addEventListener('click', ()=>{ if(inventory.wood>0){ inventory.wood--; chest.stored.wood++; updateInventory(); refreshChest(); } });
      const witW = document.createElement('button'); witW.textContent = 'Rút Gỗ'; witW.addEventListener('click', ()=>{ if(chest.stored.wood>0){ chest.stored.wood--; inventory.wood++; updateInventory(); refreshChest(); } });
      const depS = document.createElement('button'); depS.textContent = 'Gửi Đá'; depS.addEventListener('click', ()=>{ if(inventory.stone>0){ inventory.stone--; chest.stored.stone++; updateInventory(); refreshChest(); } });
      const witS = document.createElement('button'); witS.textContent = 'Rút Đá'; witS.addEventListener('click', ()=>{ if(chest.stored.stone>0){ chest.stored.stone--; inventory.stone++; updateInventory(); refreshChest(); } });
      const close = document.createElement('button'); close.textContent = 'Đóng'; close.addEventListener('click', ()=>{ ui.style.display='none'; });
      buttons.appendChild(depW); buttons.appendChild(witW); buttons.appendChild(depS); buttons.appendChild(witS); buttons.appendChild(close);
    ui.appendChild(buttons);
    document.body.appendChild(ui);
  }
  ui.style.display = 'block';
  function refreshChest(){
      const info = document.getElementById('chestInfo');
      info.textContent = `Tủ → Gỗ: ${chest.stored.wood} · Đá: ${chest.stored.stone} · Bạn → Gỗ: ${inventory.wood} · Đá: ${inventory.stone}`;
  }
  refreshChest();
}

// Central bonfire at map center
function placeCentralBonfire(){
  const geo = new THREE.CylinderGeometry(1.2,1.2,0.4,16);
  const mat = new THREE.MeshStandardMaterial({color:0xff6a2b, emissive:0xff3200, emissiveIntensity:1.0});
  const mesh = new THREE.Mesh(geo, mat);
  mesh.rotation.x = -Math.PI/2;
  const gy = (typeof getHeightAt === 'function') ? getHeightAt(0,0) : 0;
  // lift central bonfire to sit nicely above terrain
  mesh.position.set(0, gy + 0.15, 0);
  scene.add(mesh);
  const light = new THREE.PointLight(0xffcc88, 2.2, 32);
  light.position.set(0, gy + 1.8, 0);
  scene.add(light);
  const surround = new THREE.PointLight(0xffdcbc, 0.5, 48);
  surround.position.set(0, gy + 1.4, 0);
  scene.add(surround);
  const radius = 10;
  const ringGeo = new THREE.RingGeometry(radius * 0.85, radius, 48);
  const ringMat = new THREE.MeshBasicMaterial({color:0xffcc66, transparent:true, opacity:0.16, side: THREE.DoubleSide});
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = -Math.PI/2;
  ring.position.set(0, gy + 0.03, 0);
  scene.add(ring);
  // small ember sprites
  const spriteMaterial = new THREE.SpriteMaterial({color:0xffaa66});
  for(let i=0;i<12;i++){
    const s = new THREE.Sprite(spriteMaterial);
    s.scale.setScalar(0.2 + Math.random()*0.3);
    const a = Math.random()*Math.PI*2;
    const r = 0.6 + Math.random()*1.8;
    s.position.set(Math.cos(a)*r, gy + 0.6 + Math.random()*1.2, Math.sin(a)*r);
    scene.add(s);
  }
  const camp = {mesh, light, surround, ring, pos: {x:0,z:0}, effectRadius: radius, indestructible:true, central:true};
  campfires.push(camp);
}

// Torch UI toggle
const torchBtn = document.getElementById('torchBtn');
if(torchBtn){
  // initial label
  torchBtn.textContent = torchOn ? 'Đèn: ON' : 'Đèn: OFF';
  torchBtn.addEventListener('click', ()=>{
    // If torch currently on => turn off (pause burning)
    if(torchOn){ torchOn = false; torchBtn.textContent = 'Đèn: OFF'; return; }
    // If torch off but has fuel, light it without consuming
    if(torchFuel > 0){ torchOn = true; return; }
    // If no fuel, try to consume 1 inventory to add fuel and light
    if(inventoryTotal() > 0){ consumeAny(1); updateInventory(); torchFuel = 60; torchOn = true; }
  });
}

// Skill bar (bottom) with skills including 'Đặt đuốc' and 'Châm đuốc'
function createSkillBar(){
  let bar = document.getElementById('skillBar');
  if(bar) return;
  bar = document.createElement('div'); bar.id = 'skillBar';
  bar.style.position = 'fixed'; bar.style.left = '50%'; bar.style.bottom = '14px'; bar.style.transform = 'translateX(-50%)';
  bar.style.display = 'flex'; bar.style.gap = '8px'; bar.style.zIndex = 9998;

  function makeBtn(text){ const b = document.createElement('button'); b.textContent = text; b.style.padding = '10px 14px'; b.style.borderRadius='8px'; b.style.background='rgba(30,30,30,0.9)'; b.style.color='white'; b.style.border='1px solid rgba(255,255,255,0.06)'; return b; }

  const placeTorchBtn = makeBtn('Đặt đuốc');
  const refuelBtn = makeBtn('Châm đuốc');

  // place torch in front of player (consumes 1 resource)
  placeTorchBtn.addEventListener('click', ()=>{
    if(inventoryTotal() <= 0) return;
    // compute a position roughly 2 units in front of player/camera on XZ plane
    const forward = new THREE.Vector3(0,0,-1).applyQuaternion(camera.quaternion);
    const spawnPos = { x: playerBody.position.x + forward.x * 2.0, z: playerBody.position.z + forward.z * 2.0 };
    consumeAny(1); updateInventory();
    placeWorldTorch(spawnPos);
    // simple cooldown
    placeTorchBtn.disabled = true; setTimeout(()=>{ placeTorchBtn.disabled = false; }, 900);
  });

  // refuel handheld torch by 60s using wood specifically
  refuelBtn.addEventListener('click', ()=>{
    if(inventory.wood <= 0) return;
    inventory.wood--; updateInventory(); torchFuel = Math.min(300, torchFuel + 60); torchOn = true;
    refuelBtn.disabled = true; setTimeout(()=>{ refuelBtn.disabled = false; }, 800);
  });

  bar.appendChild(placeTorchBtn); bar.appendChild(refuelBtn);
  document.body.appendChild(bar);
}

createSkillBar();

// Interaction with nearby environment (trees/rocks)
const interactBtn = document.getElementById('interactBtn');
let currentResource = null; // reference to envObjects item
let currentChest = null; // reference to nearby chest
const INTERACT_RANGE = 2.2;
let interactCooldown = 0;

// Resource action UI (single contextual button)
let resAction = null;
let autoHarvestId = null;
function ensureResActionUI(){
  if(resAction) return resAction;
  const wrap = document.createElement('div'); wrap.id = 'resActionWrap'; wrap.style.position='absolute'; wrap.style.zIndex=9999; wrap.style.display='none'; wrap.style.pointerEvents='auto';
  wrap.style.transform = 'translate(-50%,-120%)';
  const btn = document.createElement('button'); btn.id = 'resActionBtn'; btn.textContent = 'Tương tác';
  wrap.appendChild(btn);
  document.body.appendChild(wrap);
  resAction = {wrap, btn};
  // handler: pointerdown starts immediate hit and continuous harvesting until release/out of range
  btn.addEventListener('pointerdown', (ev)=>{
    ev.preventDefault(); if(!currentResource) return;
    const mode = currentResource.type === 'tree' ? 'chop' : 'mine';
    // first hit immediately
    hitResource(currentResource, mode);
    // start repeating hits
    if(autoHarvestId) clearInterval(autoHarvestId);
    autoHarvestId = setInterval(()=>{
      if(!currentResource){ clearInterval(autoHarvestId); autoHarvestId = null; return; }
      const dx = currentResource.body.position.x - playerBody.position.x;
      const dz = currentResource.body.position.z - playerBody.position.z;
      if(Math.hypot(dx,dz) > INTERACT_RANGE){ clearInterval(autoHarvestId); autoHarvestId = null; return; }
      hitResource(currentResource, mode);
    }, 350);
  });
  btn.addEventListener('pointerup', ()=>{ if(autoHarvestId){ clearInterval(autoHarvestId); autoHarvestId = null; } });
  btn.addEventListener('pointercancel', ()=>{ if(autoHarvestId){ clearInterval(autoHarvestId); autoHarvestId = null; } });
  return resAction;
}

function hitResource(res, mode){
  // play hit-specific animation (heavy hammer for mining, attack for chopping)
  try{
    if(playerMixer && playerActions){
      let key = null;
      const keys = Object.keys(playerActions);
      if(mode === 'mine'){
        const prefer = ['heavy','hammer','pick'];
        for(const p of prefer){ const kk = keys.find(k=> k.toLowerCase().includes(p)); if(kk){ key = kk; break; } }
      } else {
        const prefer = ['chop','axe','attack','hit','swing'];
        for(const p of prefer){ const kk = keys.find(k=> k.toLowerCase().includes(p)); if(kk){ key = kk; break; } }
      }
      if(key && playerMixer){
        const act = playerActions[key];
        const prevAction = currentActionName || preferredIdleName;
        try{
          act.reset(); act.setLoop(THREE.LoopOnce, 1); act.clampWhenFinished = false; act.play();
          if(prevAction && playerActions[prevAction]){
            try{ playerActions[prevAction].crossFadeTo(act, 0.06, false); }catch(e){}
          }
          const onFinished = (e)=>{
            if(e.action === act){
              try{ playerMixer.removeEventListener('finished', onFinished); }catch(e){}
              // restore previous action
              if(prevAction && playerActions[prevAction]){
                const prev = playerActions[prevAction];
                try{ prev.reset(); prev.play(); act.crossFadeTo(prev, 0.12, false); }catch(e){}
              } else if(playerMixer._fadeToAction){
                try{ playerMixer._fadeToAction(preferredIdleName || currentActionName, 0.12); }catch(e){}
              }
              try{ act.stop(); }catch(e){}
            }
          };
          try{ playerMixer.addEventListener('finished', onFinished); }catch(e){}
        }catch(e){ /* ignore animation errors */ }
      }
    }
  }catch(e){ /* ignore animation errors */ }
  // mode: 'chop' or 'mine'
  const dmg = (mode==='mine') ? 22 : 18;
  res.hp -= dmg;
  if(res.mesh) res.mesh.scale.multiplyScalar(0.96);
  setTimeout(()=>{ if(res && res.mesh) res.mesh.scale.setScalar(1); }, 150);
  if(res.hp <= 0){
    if(res.type === 'rock') inventory.stone += (res.type==='rock'?3:0);
    if(res.type === 'tree') inventory.wood += (res.type==='tree'?2:0);
    updateInventory(); removeEnvObject(res); currentResource = null;
    const ui = ensureResActionUI(); ui.wrap.style.display='none';
    if(autoHarvestId){ clearInterval(autoHarvestId); autoHarvestId = null; }
  }
}

function removeEnvObject(obj){
  try{ scene.remove(obj.mesh); }catch(e){}
  try{ world.removeBody(obj.body); }catch(e){}
  const i = envObjects.indexOf(obj);
  if(i>=0) envObjects.splice(i,1);
}

function updateProximity(){
  currentResource = null;
  let best = Infinity;
  // check chests first (higher priority)
  let foundChest = null; let chestDist = Infinity;
  chests.forEach(c=>{
    const dx = c.body.position.x - playerBody.position.x; const dz = c.body.position.z - playerBody.position.z;
    const d = Math.hypot(dx,dz);
    if(d < INTERACT_RANGE && d < chestDist){ chestDist = d; foundChest = c; }
  });
  if(foundChest){ currentResource = null; currentChest = foundChest; }
  else { currentChest = null; }

  envObjects.forEach(o=>{
    const dx = o.body.position.x - playerBody.position.x;
    const dz = o.body.position.z - playerBody.position.z;
    const d = Math.hypot(dx,dz);
    if(d < INTERACT_RANGE && d < best){ best = d; currentResource = o; }
  });

    // show chest or resource UI
    const ui = ensureResActionUI();
    if(currentChest && interactBtn){
      interactBtn.style.display = 'block';
      interactBtn.textContent = 'Mở tủ đồ';
      ui.wrap.style.display = 'none';
    } else if(currentResource){
      // position resource action UI over the resource
      _tmpV.set(currentResource.mesh.position.x, currentResource.mesh.position.y + 1.0, currentResource.mesh.position.z);
      _tmpV.project(camera);
      const x = ( _tmpV.x * 0.5 + 0.5 ) * window.innerWidth;
      const y = ( -_tmpV.y * 0.5 + 0.5 ) * window.innerHeight;
      ui.wrap.style.left = `${Math.floor(x)}px`;
      ui.wrap.style.top = `${Math.floor(y)}px`;
      ui.wrap.style.display = 'block';
      // set contextual label and enable button
      if(currentResource.type === 'rock'){ ui.btn.textContent = 'Đập'; ui.btn.disabled = false; if(interactBtn){ interactBtn.style.display='block'; interactBtn.textContent='Đập đá'; } }
      else if(currentResource.type === 'tree'){ ui.btn.textContent = 'Chặt'; ui.btn.disabled = false; if(interactBtn){ interactBtn.style.display='block'; interactBtn.textContent='Chặt cây'; } }
      // show fallback interact button in case floating UI isn't visible on some devices
    } else {
      if(interactBtn) interactBtn.style.display = 'none';
      ui.wrap.style.display = 'none';
    }
}

if(interactBtn){
  interactBtn.addEventListener('pointerdown', (ev)=>{
    ev.preventDefault();
    // If near a chest -> open chest UI
    if(currentChest){ openChestUI(currentChest); return; }
    if(!currentResource) return;
    const now = performance.now();
    if(interactCooldown && now < interactCooldown) return; // cooldown
    interactCooldown = now + 300; // 300ms between hits
    // apply damage
    const dmg = currentResource.type === 'rock' ? 22 : 18;
    currentResource.hp -= dmg;
    // small visual feedback: scale briefly
    if(currentResource.mesh) currentResource.mesh.scale.multiplyScalar(0.96);
    setTimeout(()=>{ if(currentResource && currentResource.mesh) currentResource.mesh.scale.setScalar(1); }, 150);
    if(currentResource.hp <= 0){
      // grant resources (type-specific)
      const gain = currentResource.type === 'rock' ? 3 : 2;
      if(currentResource.type === 'rock') inventory.stone += gain; else inventory.wood += gain;
      updateInventory();
      // remove object
      removeEnvObject(currentResource);
      currentResource = null;
      interactBtn.style.display = 'none';
    }
  });
}

// Gather items during day by clicking/tapping
// Note: gathering is handled by action button now. Use canvas touch to move the player.
const raycaster = new THREE.Raycaster();
const pointerN = new THREE.Vector2();
let moveTarget = null; // {x,z}
let pointerActive = false;
// (long-press removed) -- skill bar provides torch placement

function setMoveTargetFromClientXY(clientX, clientY){
  pointerN.x = (clientX / window.innerWidth) * 2 - 1;
  pointerN.y = - (clientY / window.innerHeight) * 2 + 1;
  raycaster.setFromCamera(pointerN, camera);
  const intersects = raycaster.intersectObject(groundMesh, false);
  if(intersects && intersects.length>0){
    const p = intersects[0].point;
    moveTarget = {x: p.x, z: p.z};
  }
}

canvas.addEventListener('pointerdown', (e)=>{
  // start moving while pointer is down on canvas
  if(e.button !== 0) return;
  pointerActive = true;
  setMoveTargetFromClientXY(e.clientX, e.clientY);
});
canvas.addEventListener('pointermove', (e)=>{
  if(!pointerActive) return;
  setMoveTargetFromClientXY(e.clientX, e.clientY);
});
canvas.addEventListener('pointerup', (e)=>{
  pointerActive = false;
  // keep moving until reach target (optional). For now stop on release.
  moveTarget = null;
});
canvas.addEventListener('pointercancel', ()=>{ pointerActive = false; moveTarget = null; });

// Action button: tap = gather (day), long-press = place structure (if inventory)
const actionBtn = document.getElementById('actionBtn');
if(actionBtn){
  let holdTimer = 0; let holdId = null; let pointerId = null;
  const HOLD_MS = 350;
  actionBtn.addEventListener('pointerdown', (ev)=>{
    ev.preventDefault();
    pointerId = ev.pointerId;
    holdTimer = performance.now();
    holdId = setTimeout(()=>{
      // long press action: place structure if possible
      if(inventoryTotal()>0){ placeStructure(); consumeAny(1); updateInventory(); }
      holdId = null;
    }, HOLD_MS);
  });
  actionBtn.addEventListener('pointerup', (ev)=>{
    ev.preventDefault();
    if(holdId){
      clearTimeout(holdId); holdId = null;
      // short tap: gather small wood during day
      if(!isNight){ inventory.wood++; updateInventory(); }
      else { /* night tap - could be attack in future */ }
    }
    pointerId = null;
  });
  actionBtn.addEventListener('pointercancel', ()=>{ if(holdId){ clearTimeout(holdId); holdId=null; } pointerId=null; });
}

// Basic controls: tilt camera with pointer drag for mobile, WASD for desktop movement
let move = {fw:0,rt:0};
window.addEventListener('keydown', (e)=>{ if(e.key==='w') move.fw=1; if(e.key==='s') move.fw=-1; if(e.key==='a') move.rt=-1; if(e.key==='d') move.rt=1; });
window.addEventListener('keyup', (e)=>{ if(e.key==='w' || e.key==='s') move.fw=0; if(e.key==='a' || e.key==='d') move.rt=0; });

// keyboard: place chest with 'c' (cost 1 inventory)
window.addEventListener('keydown', (e)=>{
  if(e.key === 'c'){
    if(inventoryTotal() > 0){ if(placeChest()){ consumeAny(1); updateInventory(); } }
  }
});

// Joystick touch controls (mobile)
const joystick = document.getElementById('joystick');
const joystickKnob = document.getElementById('joystickKnob');
if(joystick && joystickKnob){
  let active = false;
  let startX = 0, startY = 0;
  const maxRadius = 56; // px
  function setKnob(dx, dy){
    const knobW = joystickKnob.clientWidth;
    const knobH = joystickKnob.clientHeight;
    const cx = joystick.clientWidth/2 + dx - knobW/2;
    const cy = joystick.clientHeight/2 + dy - knobH/2;
    joystickKnob.style.left = `${cx}px`;
    joystickKnob.style.top = `${cy}px`;
  }
  function resetKnob(){
    joystickKnob.style.left = '';
    joystickKnob.style.top = '';
    joystickKnob.style.transform = '';
  }
  joystick.addEventListener('pointerdown', (ev)=>{
    joystick.setPointerCapture(ev.pointerId);
    active = true;
    const rect = joystick.getBoundingClientRect();
    startX = rect.left + rect.width/2;
    startY = rect.top + rect.height/2;
  });
  joystick.addEventListener('pointermove', (ev)=>{
    if(!active) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    // clamp
    const dist = Math.sqrt(dx*dx + dy*dy);
    const r = Math.min(maxRadius, dist);
    const nx = (dist>0) ? dx/dist : 0;
    const ny = (dist>0) ? dy/dist : 0;
    const px = nx * r;
    const py = ny * r;
    setKnob(px, py);
    // map to movement [-1..1]
    move.rt = px / maxRadius;
    move.fw = -(py / maxRadius);
  });
  function endPointer(ev){
    if(active){
      joystick.releasePointerCapture(ev.pointerId);
      active = false;
      move.rt = 0; move.fw = 0;
      resetKnob();
    }
  }
  joystick.addEventListener('pointerup', endPointer);
  joystick.addEventListener('pointercancel', endPointer);
}

let last = performance.now()/1000;
function animate(){
  const now = performance.now()/1000;
  const dt = Math.min(1/30, now - last);
  last = now;
  updateDayNight(dt);
  // (Damage now handled by AI in updateMonsters)
  // player movement: touch move takes priority, otherwise keyboard moves
  const speed = 5;
  if(moveTarget){
    const dx = moveTarget.x - playerBody.position.x;
    const dz = moveTarget.z - playerBody.position.z;
    const dist = Math.hypot(dx,dz);
    if(dist > 0.35){
      const vx = (dx/dist) * speed;
      const vz = (dz/dist) * speed;
      playerBody.velocity.x = vx;
      playerBody.velocity.z = vz;
    } else {
      playerBody.velocity.x = 0;
      playerBody.velocity.z = 0;
      // arrived
      moveTarget = null;
    }
  } else {
    playerBody.velocity.x = move.rt * speed;
    playerBody.velocity.z = move.fw * -speed;
  }
  // sync mesh
  playerMesh.position.copy(playerBody.position);
  // sync GLTF model to the player's physics body
  if(playerModel){
    // position the model at the player's body
    playerModel.position.copy(playerBody.position);
    // optional: keep model upright and facing movement direction
    const vel = playerBody.velocity;
    const speed = Math.hypot(vel.x, vel.z);
    if(speed > 0.1){
      const ang = Math.atan2(vel.x, vel.z);
      playerModel.rotation.y = ang;
    }
    // animation switching: idle vs move -> prefer 'idle3' when speed low
    if(playerMixer && playerMixer._fadeToAction){
      // determine desired action key: prefer run/walk if present
      const keys = Object.keys(playerActions);
      let desired = null;
      if(speed > 0.2){
        // prefer 'run' then 'walk'
        desired = keys.find(k=>/run/.test(k)) || keys.find(k=>/walk/.test(k)) || preferredIdleName;
      } else {
        desired = preferredIdleName || keys[0];
      }
      if(desired) playerMixer._fadeToAction(desired, 0.15);
    }
  }
  // follow at fixed distance and tilt (60°)
  const yOff = CAMERA_DISTANCE * Math.sin(CAMERA_TILT_RAD);
  const zOff = CAMERA_DISTANCE * Math.cos(CAMERA_TILT_RAD);
  const camTarget = new THREE.Vector3(playerBody.position.x, playerBody.position.y + yOff, playerBody.position.z + zOff);
  camera.position.lerp(camTarget, 0.12);
  // look slightly ahead of the player (small negative z offset) so view feels angled
  camera.lookAt(playerBody.position.x, playerBody.position.y + 0.9, playerBody.position.z - 1.0);
  // physics step
  world.step(1/60, dt);
  // ensure player does not sink into terrain: clamp to terrain height + half-height
  try{
    if(typeof getHeightAt === 'function'){
      const px = playerBody.position.x, pz = playerBody.position.z;
      const groundY = getHeightAt(px, pz);
      const halfH = 1.0; // player half-height used in cannon body
      if(playerBody.position.y < groundY + halfH - 0.01){
        playerBody.position.y = groundY + halfH;
        playerBody.velocity.y = 0;
        // also sync mesh/model immediately
        playerMesh.position.copy(playerBody.position);
        if(playerModel) playerModel.position.copy(playerBody.position);
      }
    }
  }catch(e){}
  // monsters
  updateMonsters(dt);
  // campfire visuals
  updateCampfireVisuals(now);
  // proximity -> show harvest button
  updateProximity();
  // update torch position and intensity
  torch.position.set(camera.position.x, camera.position.y, camera.position.z);
  torchVisual.position.set(camera.position.x, camera.position.y - 0.2, camera.position.z - 0.6);
  // burn fuel if torch is on
  if(torchOn && isNight){
    torchFuel = Math.max(0, torchFuel - dt);
    if(torchFuel <= 0){ torchOn = false; torchFuel = 0; }
  }
  updateTorch(now);
  // update model animations
  if(playerMixer){ playerMixer.update(dt); }
  // update world-placed torches (expire after time)
  for(let i = worldTorches.length-1; i >= 0; i--){
    const t = worldTorches[i];
    if(now >= t.expire){
      try{ scene.remove(t.light); }catch(e){}
      try{ scene.remove(t.post); }catch(e){}
      worldTorches.splice(i,1);
    } else {
      // slight flicker
      t.light.intensity = 1.2 + 0.2 * Math.sin(now * 6 + t.post.position.x + t.post.position.z);
    }
  }
  // update torch button label with remaining fuel
  if(torchBtn){
    if(torchOn) torchBtn.textContent = `Đèn: ${Math.ceil(torchFuel)}s`;
    else if(torchFuel>0) torchBtn.textContent = `Đèn: ${Math.ceil(torchFuel)}s (off)`;
    else torchBtn.textContent = 'Đèn: OFF';
  }
  // structure UI
  updateStructureUI();
  // water shader/time update
  try{ if(typeof updateWaterFeatures === 'function'){ updateWaterFeatures(dt); } }catch(e){}
  if(health <= 0){
    move = {fw:0,rt:0};
    document.getElementById('hint').textContent = 'Bạn đã chết. Reload để thử lại.';
  }
  // render
  renderer.render(scene, camera);
  requestAnimationFrame(animate);
}

// spawn environment before starting
spawnEnvironment();
// place central bonfire
placeCentralBonfire();
animate();

// Responsive
window.addEventListener('resize', ()=>{ renderer.setSize(window.innerWidth, window.innerHeight); camera.aspect = window.innerWidth/window.innerHeight; camera.updateProjectionMatrix(); });

// Minimal instructions
console.log('Three Survival demo loaded. Day: collect items. Night: monsters spawn. Use Build to place a block.');