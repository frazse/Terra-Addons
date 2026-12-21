// Replay the focal rider's native meshes into a depth mask, then draw only
// the visible edge of that mask over the scene.
const DEFAULT_FOCAL_OUTLINE_COLOR = '#ffad42';

function createFocalOutline(log) {
  let targets;
  let disabled = false;
  let status = 'Waiting for the ride renderer';

  function release() {
    targets?.mask.destroy();
    targets?.color.destroy();
    targets?.outlineColor.destroy();
    targets = null;
  }

  const riderBounds = new WeakMap();
  const boundsOwners = new WeakMap();

  function boundsDistance(bounds, sim, ox, oz) {
    const x = (bounds[0] + bounds[3]) / 2 + ox;
    const y = (bounds[1] + bounds[4]) / 2;
    const z = (bounds[2] + bounds[5]) / 2 + oz;
    let distance = Infinity;
    for (const point of [sim.position, sim.midPosition]) {
      if (point && Math.abs(y - point.y) < 2.6) {
        distance = Math.min(distance, Math.hypot(x - point.x, z - point.z));
      }
    }
    return distance;
  }

  function focalMeshes(fs, queue, controller) {
    const rider = controller?.ego ?? controller?.focalRider;
    if (!rider?.sim?.position) {
      status = 'Waiting for a focal rider';
      return [];
    }
    const hidden = fs?.rig?.hideFocalRider && rider === (controller.focalRider ?? rider);
    if (hidden || rider.sim.curLod === 0) {
      status = 'Rider hidden in this camera view';
      return [];
    }

    const groups = new Map();
    for (const draw of queue?.draws ?? []) {
      const geometry = draw?.geometry;
      const buffers = geometry?.slab ?? geometry;
      const bounds = draw?.bounds;
      if (draw?.pipeline !== 'skinned' || draw.shadowOnly || !draw.groups?.[1] ||
          !buffers?.indexBuffer || !buffers.vertexBuffers?.length || draw.instances || !(bounds?.length >= 6) ||
          (boundsOwners.has(bounds) && boundsOwners.get(bounds) !== rider)) continue;
      // riders.js pushes each rider's body draw first, then the bike (and other
      // addons' extras, e.g. a saddle plate) sharing the same bounds. Outline
      // the avatar only: keep the first draw per bounds.
      if (!groups.has(bounds)) groups.set(bounds, [draw]);
    }
    const ox = fs?.origin?.[0] ?? 0, oz = fs?.origin?.[1] ?? 0;
    const others = [controller.ego, controller.focalRider, ...(controller.riders ?? [])]
      .filter((other) => other && other !== rider && other.sim !== rider.sim &&
        other.sim?.position && !other._isTerraGhost);
    const previous = riderBounds.get(rider);
    const matches = [];
    for (const [bounds, draws] of groups) {
      const world = boundsDistance(bounds, rider.sim, 0, 0);
      const local = boundsDistance(bounds, rider.sim, ox, oz);
      const relative = local < world;
      const distance = Math.min(world, local);
      if (distance >= 0.85) continue;
      const meshes = draws.map((draw) => ({ draw, relative }));
      if (bounds === previous) return meshes;
      // Like RunBike, learn ownership only when the bundle clearly belongs
      // to this rider. Keep that identity when riders later overlap.
      if (others.some((other) => boundsDistance(bounds, other.sim, relative ? ox : 0,
        relative ? oz : 0) <= distance + 0.10)) continue;
      matches.push({ bounds, meshes });
    }
    if (matches.length === 1) {
      const [{ bounds, meshes }] = matches;
      riderBounds.set(rider, bounds);
      boundsOwners.set(bounds, rider);
      return meshes;
    }
    status = matches.length ? 'Rider mesh ownership is ambiguous' : 'No focal rider meshes matched in the render queue';
    return [];
  }

  function outlineShader(samples) {
    const multisampled = samples > 1;
    const textureType = multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
    return `
      @group(0) @binding(0) var riderDepth: ${textureType};
      @group(0) @binding(1) var sceneDepth: ${textureType};
      @group(0) @binding(2) var<uniform> outlineColor: vec4f;

      @vertex fn vertexMain(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
        let p = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
        return vec4f(p[vertex], 0, 1);
      }

      fn visibleDepth(point: vec2i) -> f32 {
        var visible = 1.0;
        for (var sampleIndex = 0; sampleIndex < ${samples}; sampleIndex++) {
          let depth = textureLoad(riderDepth, point, sampleIndex);
          let scene = textureLoad(sceneDepth, point, sampleIndex);
          if (depth <= scene + 0.000002) { visible = min(visible, depth); }
        }
        return visible;
      }

      @fragment fn shade(@builtin(position) position: vec4f) -> @location(0) vec4f {
        let point = vec2i(position.xy);
        if (visibleDepth(point) < 1.0) { discard; }

        let limit = vec2i(textureDimensions(riderDepth)) - 1;
        let offsets = array(vec2i(-3, 0), vec2i(3, 0), vec2i(0, -3), vec2i(0, 3),
          vec2i(-2, -2), vec2i(2, -2), vec2i(-2, 2), vec2i(2, 2));
        var edge = 1.0;
        for (var i = 0; i < 8; i++) {
          edge = min(edge, visibleDepth(clamp(point + offsets[i], vec2i(0), limit)));
        }
        if (edge >= 1.0) { discard; }

        var foreground = 1.0;
        for (var sampleIndex = 0; sampleIndex < ${samples}; sampleIndex++) {
          foreground = min(foreground, textureLoad(sceneDepth, point, sampleIndex));
        }
        if (foreground + 0.000002 < edge) { discard; }
        return outlineColor;
      }
    `;
  }

  function getTargets(gpu, width, height, format, samples) {
    if (targets?.gpu === gpu && targets.width === width && targets.height === height &&
        targets.format === format && targets.samples === samples) return targets;
    release();
    const size = [width, height];
    const common = { size, sampleCount: samples };
    const mask = gpu.createTexture({
      ...common, format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    let color, outlineColor;
    try {
      color = gpu.createTexture({ ...common, format, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      outlineColor = gpu.createBuffer({
        size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const shader = gpu.createShaderModule({ label: 'Terra focal outline', code: outlineShader(samples) });
      const pipeline = gpu.createRenderPipeline({
        layout: 'auto',
        vertex: { module: shader, entryPoint: 'vertexMain' },
        fragment: {
          module: shader, entryPoint: 'shade',
          targets: [{
            format,
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
            },
          }],
        },
      });
      return targets = { gpu, width, height, format, samples, mask, color, outlineColor, pipeline,
        maskView: mask.createView(), colorView: color.createView() };
    } catch (error) {
      mask.destroy();
      color?.destroy();
      outlineColor?.destroy();
      throw error;
    }
  }

  function captureMeshes(pass, meshes, captured) {
    const meshByGroup = new Map(meshes.map(({ draw }) => [draw.groups[1], draw]));
    let pipeline;
    const bindings = new Map();
    const { setPipeline, setBindGroup, drawIndexed } = pass;
    pass.setPipeline = function (nextPipeline) {
      pipeline = nextPipeline;
      return setPipeline.call(this, nextPipeline);
    };
    pass.setBindGroup = function (index, group, ...offsets) {
      bindings.set(index, [index, group, ...offsets]);
      return setBindGroup.call(this, index, group, ...offsets);
    };
    pass.drawIndexed = function (...args) {
      const geometry = meshByGroup.get(bindings.get(1)?.[1])?.geometry;
      if (geometry && args[0] === geometry.indexCount &&
          (args[2] ?? 0) === (geometry.indexOffset ?? 0) &&
          (args[3] ?? 0) === (geometry.vertexOffset ?? 0)) {
        captured.push({ pipeline, groups: [...bindings.values()].filter(([index, group]) =>
          index < 4 && group), buffers: geometry.slab ?? geometry,
          indexFormat: geometry.slab ? 'uint32' : geometry.indexFormat ?? 'uint32', args });
      }
      return drawIndexed.apply(this, args);
    };
  }

  function disable(error) {
    if (disabled) return;
    disabled = true;
    release();
    status = 'WebGPU error: ' + (error.message || error);
    log('Focal rider outline disabled:', status);
  }

  function outlineScissor(fs, bounds, width, height) {
    const matrix = fs.camera?.viewProj;
    if (!matrix || !fs.origin) return null;
    let left = width, right = 0, top = height, bottom = 0;
    for (let i = 0; i < 8; i++) {
      const x = bounds[i & 1 ? 3 : 0] - fs.origin[0];
      const y = bounds[i & 2 ? 4 : 1];
      const z = bounds[i & 4 ? 5 : 2] - fs.origin[1];
      const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
      if (!(w > 0)) return null;
      const px = (0.5 + 0.5 * (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) / w) * width;
      const py = (0.5 - 0.5 * (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) / w) * height;
      if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
      left = Math.min(left, px);
      right = Math.max(right, px);
      top = Math.min(top, py);
      bottom = Math.max(bottom, py);
    }
    const x = Math.max(0, Math.floor(left) - 3), y = Math.max(0, Math.floor(top) - 3);
    return [x, y, Math.max(0, Math.min(width, Math.ceil(right) + 3) - x),
      Math.max(0, Math.min(height, Math.ceil(bottom) + 3) - y)];
  }

  function setOutlineColor(resources, setting) {
    const hex = typeof setting === 'string' && /^#[0-9a-f]{6}$/i.test(setting)
      ? setting.toLowerCase() : DEFAULT_FOCAL_OUTLINE_COLOR;
    if (resources.colorHex === hex) return;
    const rgb = Number.parseInt(hex.slice(1), 16);
    const color = new Float32Array([(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, 0.94]);
    resources.gpu.queue.writeBuffer(resources.outlineColor, 0, color);
    resources.colorHex = hex;
  }

  function renderOutline(gpu, texture, scene, captured, fs, bounds, color) {
    gpu.pushErrorScope('validation');
    try {
      const { width, height, format } = texture;
      const scissor = outlineScissor(fs, bounds, width, height);
      if (scissor && (!scissor[2] || !scissor[3])) {
        status = 'Focal rider outside the camera view';
        return;
      }
      const resources = getTargets(gpu, width, height, format, scene.samples);
      setOutlineColor(resources, color);
      const encoder = gpu.createCommandEncoder({ label: 'Terra focal outline' });
      const mask = encoder.beginRenderPass({
        colorAttachments: [{ view: resources.colorView, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: resources.maskView, depthLoadOp: 'clear',
          depthClearValue: 1, depthStoreOp: 'store' },
      });
      for (const draw of captured) {
        mask.setPipeline(draw.pipeline);
        for (const group of draw.groups) mask.setBindGroup(...group);
        draw.buffers.vertexBuffers.forEach((buffer, slot) => mask.setVertexBuffer(slot, buffer));
        mask.setIndexBuffer(draw.buffers.indexBuffer, draw.indexFormat);
        mask.drawIndexed(...draw.args);
      }
      mask.end();

      const outline = encoder.beginRenderPass({
        colorAttachments: [{ view: texture.createView(), loadOp: 'load', storeOp: 'store' }],
      });
      if (scissor) outline.setScissorRect(...scissor);
      outline.setPipeline(resources.pipeline);
      outline.setBindGroup(0, gpu.createBindGroup({
        layout: resources.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: resources.maskView },
          { binding: 1, resource: scene.depth },
          { binding: 2, resource: { buffer: resources.outlineColor } },
        ],
      }));
      outline.draw(3);
      outline.end();
      gpu.queue.submit([encoder.finish()]);
      status = `Outline pass submitted for ${captured.length} rider mesh${captured.length === 1 ? '' : 'es'}`;
    } catch (error) {
      disable(error);
    } finally {
      gpu.popErrorScope().then((error) => { if (error) disable(error); }).catch(disable);
    }
  }

  function render(engine, fs, queue, controller, renderScene, color) {
    const gpu = engine.device?.gpu, context = engine.device?.context;
    if (disabled) return renderScene();
    if (!gpu || !context) {
      status = 'WebGPU ride renderer unavailable';
      return renderScene();
    }
    const meshes = focalMeshes(fs, queue, controller);
    if (!meshes.length) return renderScene();

    const originalEncoder = gpu.createCommandEncoder;
    const originalTexture = context.getCurrentTexture;
    const captured = [];
    let texture, scene;
    context.getCurrentTexture = function (...args) {
      texture = originalTexture.apply(this, args);
      return texture;
    };
    gpu.createCommandEncoder = function (...args) {
      const encoder = originalEncoder.apply(this, args);
      const begin = encoder.beginRenderPass;
      encoder.beginRenderPass = function (desc) {
        const color = desc.colorAttachments?.[0], depth = desc.depthStencilAttachment;
        if (texture && !scene && desc.colorAttachments.length === 1 &&
            color?.loadOp === 'clear' && depth?.depthClearValue === 1 && depth.depthLoadOp === 'clear') {
          scene = { depth: depth.view, samples: color.resolveTarget ? 4 : 1 };
          const pass = begin.call(this, { ...desc, depthStencilAttachment: { ...depth, depthStoreOp: 'store' } });
          captureMeshes(pass, meshes, captured);
          return pass;
        }
        return begin.call(this, desc);
      };
      return encoder;
    };

    let result;
    try {
      result = renderScene();
    } finally {
      gpu.createCommandEncoder = originalEncoder;
      context.getCurrentTexture = originalTexture;
    }
    if (scene && texture && captured.length) {
      const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (const { draw, relative } of meshes) {
        const offsets = relative ? [fs.origin[0], 0, fs.origin[1]] : [0, 0, 0];
        for (let axis = 0; axis < 3; axis++) {
          bounds[axis] = Math.min(bounds[axis], draw.bounds[axis] + offsets[axis]);
          bounds[axis + 3] = Math.max(bounds[axis + 3], draw.bounds[axis + 3] + offsets[axis]);
        }
      }
      renderOutline(gpu, texture, scene, captured, fs, bounds, color);
    } else {
      status = scene ? 'No selected rider meshes drawn in the scene pass' : 'Scene depth pass unavailable';
    }
    return result;
  }

  return { render, release, get status() { return status; } };
}
