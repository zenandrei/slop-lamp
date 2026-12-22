"""Exports Meta's Video Seal 1.0 detector to ONNX: how extension/models/videoseal_detector.onnx was made.

    pip install "torch==2.8.*" "torchvision==0.23.*" "timm==0.9.16" onnx videoseal
    python tools/export_videoseal.py videoseal_detector.onnx

The pip package leaves out configs/attenuation.yaml. Copy it from
https://github.com/facebookresearch/videoseal into ./configs/ first.

Keep the model in fp32. On WebGPU, fp16 overflows in the global response normalization and gives wrong
answers, and int8 falls back to the CPU and is far slower.
"""
import sys
from pathlib import Path

import torch
import videoseal

model = videoseal.load(Path(videoseal.__file__).parent / "cards" / "videoseal_1.0.yaml")
model.eval()
# input: Nx3x256x256 RGB in [0,1]; output: Nx257 logits, [0] unused, [1:] the 256 message bits
torch.onnx.export(model.detector, torch.rand(1, 3, 256, 256), sys.argv[1], input_names=["image"], output_names=["preds"],
                  dynamic_axes={"image": {0: "batch"}, "preds": {0: "batch"}}, opset_version=17, dynamo=False)
