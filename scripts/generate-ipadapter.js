#!/usr/bin/env node

/**
 * generate-ipadapter.js — IP-Adapter guided generation for structural subjects.
 *
 * Uses a reference image to guide the shape/structure of the output
 * while the text prompt adds identity-specific details.
 *
 * Usage:
 *   node scripts/generate-ipadapter.js --subject corrigan --ref <image> --seeds 4
 *   sdlab generate:ipadapter --subject corrigan --ref <image> --seeds 4 --project star-freight
 */

import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs, getProjectName, parseNumberFlag } from "../lib/args.js";
import { getProjectRoot, resolveSafeProjectPath } from "../lib/paths.js";
import { inputError, runtimeError, handleCliError } from "../lib/errors.js";
import { comfyHealth, submitAndWait, downloadImage, uploadImage } from "../lib/comfyui.js";
import { assertNotFrozenBySubject } from "../lib/freeze-gate.js";
import { isResumable, logResumedSkip } from "./_resume.js";
import { setLogLevel } from "../lib/log.js";

const DEFAULTS = {
  checkpoint: "dreamshaperXL_v21TurboDPMSDE.safetensors",
  loras: [{ name: "classipeintxl_v21.safetensors", weight: 1.0 }],
  ipadapter_model: "ip-adapter-plus_sdxl_vit-h.safetensors",
  clip_vision_model: "CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors",
  steps: 10,
  cfg: 2.5,
  sampler: "dpmpp_sde",
  scheduler: "karras",
  width: 1024,
  height: 1024,
  base_seed: 27200,
};

function parseLocalArgs(argv) {
  const { flags } = parseArgs(argv, {
    flags: {
      project: { type: 'string' },
      game: { type: 'string' },
      subject: { type: 'string' },
      ref: { type: 'string' },
      prompt: { type: 'string' },
      negative: { type: 'string' },
      seeds: { type: 'string' },
      weight: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      reason: { type: 'string' },
      'dry-run': { type: 'boolean' },
      resume: { type: 'boolean' },
      'i-know': { type: 'boolean' },
      quiet: { type: 'boolean', alias: 'q' },
      verbose: { type: 'boolean', alias: 'v' },
    },
    deprecated: { game: 'project' },
  });
  if (flags.quiet) setLogLevel('quiet');
  else if (flags.verbose) setLogLevel('verbose');

  return {
    subject: flags.subject ?? "unknown",
    refPath: flags.ref ?? null,
    prompt: flags.prompt ?? null,
    negative: flags.negative ?? null,
    seeds: parseNumberFlag('seeds', flags.seeds ?? "4", { int: true, min: 1 }),
    weight: parseNumberFlag('weight', flags.weight ?? "0.55", { min: 0, max: 2 }),
    start: parseNumberFlag('start', flags.start ?? "0.0", { min: 0, max: 1 }),
    end: parseNumberFlag('end', flags.end ?? "0.8", { min: 0, max: 1 }),
    dryRun: flags['dry-run'] === true,
    resume: flags.resume === true,
    iKnow: flags['i-know'] === true,
    bypassReason: flags.reason ?? null,
  };
}

function buildIPAdapterWorkflow(prompt, negativePrompt, seed, refImageName, weight, start, end) {
  const nodes = {};
  let nextId = 1;

  const ckptId = String(nextId++);
  nodes[ckptId] = {
    class_type: "CheckpointLoaderSimple",
    inputs: { ckpt_name: DEFAULTS.checkpoint },
  };

  let modelOut = [ckptId, 0];
  let clipOut = [ckptId, 1];

  for (const lora of DEFAULTS.loras) {
    const loraId = String(nextId++);
    nodes[loraId] = {
      class_type: "LoraLoader",
      inputs: {
        model: modelOut, clip: clipOut,
        lora_name: lora.name,
        strength_model: lora.weight, strength_clip: lora.weight,
      },
    };
    modelOut = [loraId, 0];
    clipOut = [loraId, 1];
  }

  // CLIP Vision
  const clipVisionId = String(nextId++);
  nodes[clipVisionId] = {
    class_type: "CLIPVisionLoader",
    inputs: { clip_name: DEFAULTS.clip_vision_model },
  };

  // IP-Adapter model
  const ipaLoaderId = String(nextId++);
  nodes[ipaLoaderId] = {
    class_type: "IPAdapterModelLoader",
    inputs: { ipadapter_file: DEFAULTS.ipadapter_model },
  };

  // Load reference image
  const refImgId = String(nextId++);
  nodes[refImgId] = {
    class_type: "LoadImage",
    inputs: { image: refImageName },
  };

  // Apply IP-Adapter
  const ipaApplyId = String(nextId++);
  nodes[ipaApplyId] = {
    class_type: "IPAdapterAdvanced",
    inputs: {
      model: modelOut,
      ipadapter: [ipaLoaderId, 0],
      clip_vision: [clipVisionId, 0],
      image: [refImgId, 0],
      weight,
      weight_type: "linear",
      combine_embeds: "concat",
      embeds_scaling: "V only",
      start_at: start,
      end_at: end,
    },
  };
  modelOut = [ipaApplyId, 0];

  const posId = String(nextId++);
  nodes[posId] = {
    class_type: "CLIPTextEncode",
    inputs: { text: prompt, clip: clipOut },
  };

  const negId = String(nextId++);
  nodes[negId] = {
    class_type: "CLIPTextEncode",
    inputs: { text: negativePrompt, clip: clipOut },
  };

  const latentId = String(nextId++);
  nodes[latentId] = {
    class_type: "EmptyLatentImage",
    inputs: { width: DEFAULTS.width, height: DEFAULTS.height, batch_size: 1 },
  };

  const samplerId = String(nextId++);
  nodes[samplerId] = {
    class_type: "KSampler",
    inputs: {
      model: modelOut,
      positive: [posId, 0],
      negative: [negId, 0],
      latent_image: [latentId, 0],
      seed,
      steps: DEFAULTS.steps,
      cfg: DEFAULTS.cfg,
      sampler_name: DEFAULTS.sampler,
      scheduler: DEFAULTS.scheduler,
      denoise: 1.0,
    },
  };

  const vaeId = String(nextId++);
  nodes[vaeId] = {
    class_type: "VAEDecode",
    inputs: { samples: [samplerId, 0], vae: [ckptId, 2] },
  };

  const saveId = String(nextId++);
  nodes[saveId] = {
    class_type: "SaveImage",
    inputs: { images: [vaeId, 0], filename_prefix: "ipa" },
  };

  return nodes;
}

export async function run(argv = process.argv.slice(2)) {
  const projectName = getProjectName(argv);
  const GAME_ROOT = getProjectRoot(projectName);
  const COMFY_URL = process.env.COMFY_URL || "http://127.0.0.1:8188";

  const opts = parseLocalArgs(argv);

  if (!opts.refPath) {
    throw inputError('INPUT_MISSING_FLAG', "--ref <path> is required");
  }
  if (!opts.prompt) {
    throw inputError('INPUT_MISSING_FLAG', "--prompt is required");
  }

  // Freeze gate (advisory): refuse if the subject's canon entry is frozen.
  await assertNotFrozenBySubject(GAME_ROOT, opts.subject, {
    action: 'generate:ipadapter',
    allowSoftAdvisoryBypass: opts.iKnow,
    bypassReason: opts.bypassReason,
    by: 'mike',
  });

  // Validate --ref path stays inside project tree.
  const safeRefPath = resolveSafeProjectPath(GAME_ROOT, opts.refPath, { flagName: 'ref' });

  const negative = opts.negative ||
    "photorealistic, photograph, 3d render, anime, cartoon, text, watermark, blurry, low quality";

  console.log("\x1b[1mstyle-dataset-lab\x1b[0m IP-Adapter structural discovery");
  console.log(`  Subject: ${opts.subject}`);
  console.log(`  Reference: ${opts.refPath}`);
  console.log(`  IP-Adapter: ${DEFAULTS.ipadapter_model}`);
  console.log(`  Weight: ${opts.weight}, Range: ${opts.start}-${opts.end}`);
  console.log(`  Seeds: ${opts.seeds}`);
  console.log("");

  const refFilename = `ipa_ref_${opts.subject}.png`;

  if (!opts.dryRun) {
    const online = await comfyHealth(COMFY_URL);
    if (!online) {
      throw runtimeError('RUNTIME_COMFY_UNREACHABLE', "ComfyUI not reachable at " + COMFY_URL);
    }
    console.log("\x1b[32m+\x1b[0m ComfyUI online");

    await uploadImage(safeRefPath, refFilename, COMFY_URL);
    console.log(`\x1b[32m+\x1b[0m Reference uploaded: ${refFilename}`);
  }

  // SDL-M11: only create the output dir on a real run — a --dry-run preview
  // must be side-effect-free (README.md promises "preview the effect first").
  if (!opts.dryRun) {
    await mkdir(join(GAME_ROOT, "outputs/candidates"), { recursive: true });
  }

  let skipped = 0;
  for (let si = 0; si < opts.seeds; si++) {
    const seed = DEFAULTS.base_seed + si;
    const assetId = `${opts.subject}_ipa_s${si}`;
    const destPath = `outputs/candidates/${assetId}.png`;

    // H5: --resume skips a seed slot whose output image already exists.
    // Seed here is derived from the loop index (si), not an externally
    // mutated running counter, so skipping never desyncs a later seed — the
    // for-loop's own si++ always fires regardless of this continue.
    if (opts.resume && !opts.dryRun && isResumable(GAME_ROOT, assetId, { requireRecord: false })) {
      logResumedSkip(si + 1, opts.seeds, assetId);
      skipped++;
      continue;
    }

    console.log(`  [${si + 1}/${opts.seeds}] ${assetId} (seed: ${seed})`);

    if (opts.dryRun) continue;

    const startMs = Date.now();
    const workflow = buildIPAdapterWorkflow(
      opts.prompt, negative, seed,
      refFilename, opts.weight, opts.start, opts.end
    );

    try {
      const result = await submitAndWait(workflow, COMFY_URL, { clientPrefix: 'ipa' });
      const elapsed = Date.now() - startMs;

      const outputs = result.outputs || {};
      let imageFile = null;
      let imageSubfolder = "";
      for (const nodeOut of Object.values(outputs)) {
        if (nodeOut.images?.length > 0) {
          imageFile = nodeOut.images[0].filename;
          imageSubfolder = nodeOut.images[0].subfolder || "";
          break;
        }
      }

      if (!imageFile) {
        console.log("    \x1b[33m!\x1b[0m No output image");
        continue;
      }

      const imgData = await downloadImage(imageFile, imageSubfolder, COMFY_URL);
      await writeFile(join(GAME_ROOT, destPath), imgData);
      console.log(`    \x1b[32m+\x1b[0m ${destPath} (${elapsed}ms, ${imgData.length} bytes)`);
    } catch (err) {
      console.log(`    \x1b[31mx\x1b[0m ${err.message}`);
    }
  }

  const skippedSuffix = skipped > 0 ? ` (${skipped} resumed)` : '';
  console.log(`\n\x1b[32m+\x1b[0m IP-Adapter discovery complete${skippedSuffix}`);
  if (opts.dryRun) console.log("  (dry run)");
}

// Direct execution guard
if (process.argv[1] && (process.argv[1].endsWith('generate-ipadapter.js') || process.argv[1].endsWith('generate-ipadapter'))) {
  run().catch(handleCliError);
}
