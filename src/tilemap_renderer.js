import * as THREE from 'three';

// Simple tileset loader and tilemap renderer for Three.js
// - loads an atlas image and slices it logically into tiles of tileW x tileH (pixels)
// - creates a ground tilemap as individual planes (easy demo; can be optimized later with InstancedMesh)

export function loadTileset(url, tileW=64, tileH=64){
  return new Promise((resolve, reject)=>{
    const img = new Image();
    img.onload = ()=>{
      const imgW = img.naturalWidth; const imgH = img.naturalHeight;
      const cols = Math.floor(imgW / tileW); const rows = Math.floor(imgH / tileH);
      const loader = new THREE.TextureLoader();
      loader.load(url, (tex)=>{
        tex.magFilter = THREE.NearestFilter; tex.minFilter = THREE.NearestMipMapLinearFilter;
        resolve({ texture: tex, tileW, tileH, imgW, imgH, cols, rows });
      }, undefined, (err)=>{ reject(err); });
    };
    img.onerror = (e)=>{ reject(new Error('Failed to load image: ' + url)); };
    img.src = url;
  });
}

function makeTileGeometry(tileIndex, tileset, worldTileSize=1.0){
  const cols = tileset.cols; const rows = tileset.rows;
  const col = tileIndex % cols;
  const row = Math.floor(tileIndex / cols);
  const u0 = (col * tileset.tileW) / tileset.imgW;
  const v0 = 1.0 - ((row+1) * tileset.tileH) / tileset.imgH; // invert V
  const u1 = ((col+1) * tileset.tileW) / tileset.imgW;
  const v1 = 1.0 - (row * tileset.tileH) / tileset.imgH;

  const geo = new THREE.PlaneGeometry(worldTileSize, worldTileSize);
  // set UVs to tile region
  const uv = geo.attributes.uv.array;
  // uv order: [0,0, 1,0, 1,1, 0,1]
  uv[0] = u0; uv[1] = v0;
  uv[2] = u1; uv[3] = v0;
  uv[4] = u1; uv[5] = v1;
  uv[6] = u0; uv[7] = v1;
  geo.attributes.uv.needsUpdate = true;
  geo.rotateX(-Math.PI/2);
  return geo;
}

export function createTilemap(scene, tileset, map2d, worldTileSize = 1.5, terrain=null){
  const group = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ map: tileset.texture, transparent: true });
  const rows = map2d.length; const cols = map2d[0] ? map2d[0].length : 0;
  for(let r=0;r<rows;r++){
    for(let c=0;c<cols;c++){
      const idx = map2d[r][c];
      if(idx === null || idx === undefined || idx < 0) continue;
      const geo = makeTileGeometry(idx, tileset, worldTileSize);
      const m = new THREE.Mesh(geo, mat);
      // position: center the grid on world origin
      const worldX = (c - cols/2) * worldTileSize + worldTileSize/2;
      const worldZ = (r - rows/2) * worldTileSize + worldTileSize/2;
      let hy = 0;
      if(terrain && typeof terrain.getHeightAt === 'function') hy = terrain.getHeightAt(worldX, worldZ);
      m.position.set(worldX, hy + 0.02, worldZ);
      m.receiveShadow = true; m.castShadow = false;
      group.add(m);
    }
  }
  scene.add(group);
  return group;
}

export function createInstancedTilemap(scene, tileset, map2d, worldTileSize = 1.5, terrain=null){
  const rows = map2d.length; const cols = map2d[0] ? map2d[0].length : 0;
  const positionsByIndex = new Map();
  for(let r=0;r<rows;r++){
    for(let c=0;c<cols;c++){
      const idx = map2d[r][c];
      if(idx === null || idx === undefined || idx < 0) continue;
      const worldX = (c - cols/2) * worldTileSize + worldTileSize/2;
      const worldZ = (r - rows/2) * worldTileSize + worldTileSize/2;
      let hy = 0; if(terrain && typeof terrain.getHeightAt === 'function') hy = terrain.getHeightAt(worldX, worldZ);
      if(!positionsByIndex.has(idx)) positionsByIndex.set(idx, []);
      positionsByIndex.get(idx).push({x: worldX, y: hy + 0.02, z: worldZ});
    }
  }
  const group = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ map: tileset.texture, transparent: true });
  positionsByIndex.forEach((arr, idx)=>{
    const geo = makeTileGeometry(idx, tileset, worldTileSize);
    const inst = new THREE.InstancedMesh(geo, mat, arr.length);
    const dummy = new THREE.Object3D();
    for(let i=0;i<arr.length;i++){
      const p = arr[i];
      dummy.position.set(p.x, p.y, p.z);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = false; inst.receiveShadow = true;
    group.add(inst);
  });
  scene.add(group);
  return group;
}

export function generateRandomMap(rows, cols, tileCount){
  const out = new Array(rows);
  for(let r=0;r<rows;r++){
    out[r] = new Array(cols);
    for(let c=0;c<cols;c++){
      out[r][c] = Math.floor(Math.random()*tileCount);
    }
  }
  return out;
}

// Compute minimum distance from point (x,z) to a polyline path (array of {x,z})
function minDistanceToPath(x, z, path){
  if(!path || !path.length) return Infinity;
  let minD = Infinity;
  for(let k=0;k<path.length-1;k++){
    const a = path[k], b = path[k+1];
    const vx = b.x - a.x; const vz = b.z - a.z; const denom = (vx*vx + vz*vz) || 1;
    const t = Math.max(0, Math.min(1, ((x - a.x)*vx + (z - a.z)*vz) / denom));
    const px = a.x + t*vx; const pz = a.z + t*vz; const d = Math.hypot(x-px, z-pz);
    if(d < minD) minD = d;
  }
  return minD;
}

// Generate a tilemap (2D array of tile indices) based on water path from waterHelper
// options: { waterIndex, shoreIndex, landIndex, shoreWidthMultiplier }
export function generateTilemapFromWater(tileset, terrain, waterHelper, rows, cols, worldTileSize=2.0, options={}){
  const out = new Array(rows);
  const waterIdx = options.waterIndex != null ? options.waterIndex : Math.max(0, tileset.cols*tileset.rows - 1);
  const shoreIdx = options.shoreIndex != null ? options.shoreIndex : Math.max(0, tileset.cols*tileset.rows - 2);
  const landIdx = options.landIndex != null ? options.landIndex : 0;
  const shoreMul = options.shoreWidthMultiplier || 1.2;
  const path = waterHelper && waterHelper.path ? waterHelper.path : [];
  // estimate river width by options or default
  const riverWidth = options.riverWidth || 4;
  for(let r=0;r<rows;r++){
    out[r] = new Array(cols).fill(landIdx);
    for(let c=0;c<cols;c++){
      const worldX = (c - cols/2) * worldTileSize + worldTileSize/2;
      const worldZ = (r - rows/2) * worldTileSize + worldTileSize/2;
      const d = minDistanceToPath(worldX, worldZ, path);
      if(d <= riverWidth * 0.6){ out[r][c] = waterIdx; }
      else if(d <= riverWidth * shoreMul){ out[r][c] = shoreIdx; }
      else out[r][c] = landIdx;
    }
  }
  return out;
}
