# Garment Classifier — a small, honest fine-tune

The one hand-trained model in this project (everything else GenAI is a
hosted API call). Deliberately small and finishable: a pretrained ResNet-18
fine-tuned to classify garment category, trained in **~4 minutes on CPU**,
with real held-out metrics and known failure modes.

## Dataset

**Fashion-MNIST** (Xiao, Rasul & Vollgraf, 2017 — MIT license,
auto-downloaded by `torchvision`): 70,000 28×28 grayscale product images in
10 classes (t-shirt/top, trouser, pullover, dress, coat, sandal, shirt,
sneaker, bag, ankle boot). Chosen because it is permissively licensed,
one-line reproducible, and genuinely about garment category — while being
small enough that the fine-tune stays a side-track, not a project.
Subset used: 12,000 training images, 2,000 validation, and the **official
untouched 10,000-image test split** for final numbers.

## Model & training setup

- **Architecture:** torchvision ResNet-18, ImageNet-pretrained. Everything
  frozen except `layer4` and a fresh 10-class linear head. Why: freezing the
  early layers cuts CPU compute ~4× and fights overfitting on a 12k subset;
  `layer4` stays trainable because flat grayscale product shots are far from
  ImageNet's photo domain, so the top of the backbone needs to move.
- **Input pipeline:** 28→64px resize, grayscale expanded to 3 channels,
  ImageNet normalization (the pretrained stem expects it).
- **Optimizer:** AdamW, lr 3e-4 on trainable params only, batch 128,
  3 epochs, seed 42. Hardware: CPU. Wall clock: 241s.

Reproduce with:

```bash
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/python train.py            # writes metrics.json, plots/, checkpoints/
```

## Results (held-out official test split, n=10,000)

| Metric | Value |
|---|---|
| Accuracy | **88.2%** |
| Macro F1 | **0.883** |

Validation trajectory: 87.2% → 88.7% → 88.4% accuracy over the three
epochs (train loss 0.49 → 0.18 → 0.09) — the small epoch-3 validation dip
against a still-falling train loss is mild overfitting beginning, which is
why training stops at 3.

Per-class F1 tells the real story:

| Easy (F1 ≥ 0.94) | Hard |
|---|---|
| trouser 0.98, bag 0.98, sandal 0.97, ankle boot 0.96, sneaker 0.95 | **shirt 0.68**, coat 0.81, t-shirt/top 0.82, pullover 0.83, dress 0.86 |

The model is excellent at silhouette-distinct classes and weakest exactly
where humans squint too: *shirt* vs *t-shirt* vs *pullover* vs *coat* are
all upper-body garments whose difference at 28px grayscale is collar
detail, buttons, and fabric — information the resolution barely carries.
Notably, collapsing to the 3-way taxonomy the try-on pipeline actually
uses (top / bottom / dress) would put nearly all of that confusion inside
one bucket: the "hard" classes are all *tops*.

![loss](plots/loss.png) ![val](plots/val_metrics.png)

## Role in the system (and why a classifier AND a VLM)

The conditioning pipeline in Service B uses a Claude vision call for rich
structured attributes (fabric texture, natural-language description) that a
10-class classifier cannot produce. This classifier's design role is the
opposite end of the cost curve: a free, local, millisecond pre-filter —
"is this image plausibly a garment, and roughly which slot?" — worth
running *before* spending a paid VLM call. Wiring it into Service B is
left un-done deliberately (the spec makes it optional and the time-box was
firm); the checkpoint (`checkpoints/garment_classifier.pt`, gitignored,
regenerable by `train.py`) loads with five lines of torch.

## What I'd do with more time / data / compute

1. **Real product photos.** Fashion-MNIST's 28px grayscale is the binding
   constraint — the shirt-family confusion is mostly resolution. A dataset
   like Fashion-Product-Images (44k color product shots with category
   labels) at 224px would attack exactly the weak classes.
2. **Unfreeze progressively.** Discriminative learning rates (head first,
   then layer4/3) typically buys 1–3 points over frozen-backbone training.
3. **Augmentation** (random crop/flip/erase) — currently none; at 3 epochs
   on 12k images it wasn't the bottleneck, at larger scale it would be.
4. **Calibrate + threshold** for the pre-filter role: the gate wants
   "confidently a garment / confidently not / unsure → send to VLM anyway,"
   which is a calibration problem, not an accuracy problem.
5. **Evaluate the 3-class collapse** explicitly, since that is the taxonomy
   the try-on pipeline consumes.
