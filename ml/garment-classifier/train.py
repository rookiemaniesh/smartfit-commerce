"""Fine-tune a pretrained ResNet-18 to classify garment category.

This is the one hand-trained component of the project (spec 3.9) — small
and deliberately finishable. Dataset: Fashion-MNIST (Xiao et al. 2017,
MIT license, auto-downloaded by torchvision) — 10 garment/footwear
classes, 28x28 grayscale. We fine-tune rather than train from scratch:
ImageNet features transfer even to low-res product images, and the point
is to demonstrate a competent, honest fine-tune, not a research result.

Setup (CPU-friendly, ~5-10 min):
  - ResNet-18 pretrained on ImageNet; backbone frozen except layer4 + fc.
    Freezing early layers cuts compute ~4x and combats overfitting on a
    small subset; layer4 stays trainable because Fashion-MNIST's domain
    (flat grayscale product shots) is far from ImageNet photos.
  - Images resized 28->64 and expanded to 3 channels to fit the stem.
  - 12,000 training images (stratified subset), 2,000 held-out validation,
    the official 10,000-image test split for final metrics.
  - AdamW lr=3e-4 on trainable params, batch 128, 3 epochs.

Outputs: checkpoints/garment_classifier.pt, metrics.json, plots/*.png.
Run: .venv/bin/python train.py [--epochs 3] [--train-size 12000]
"""

import argparse
import json
import random
import time
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import torch
from sklearn.metrics import classification_report, f1_score
from torch import nn
from torch.utils.data import DataLoader, Subset
from torchvision import datasets, models, transforms

CLASSES = [
    "t-shirt/top", "trouser", "pullover", "dress", "coat",
    "sandal", "shirt", "sneaker", "bag", "ankle boot",
]

SEED = 42


def set_seed(seed: int) -> None:
    """Full determinism isn't guaranteed on all backends, but this makes
    runs comparable enough to reason about."""
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)


def build_model() -> nn.Module:
    """Pretrained ResNet-18 with a fresh 10-class head; only layer4+fc train."""
    model = models.resnet18(weights=models.ResNet18_Weights.IMAGENET1K_V1)
    for name, param in model.named_parameters():
        param.requires_grad = name.startswith("layer4") or name.startswith("fc")
    model.fc = nn.Linear(model.fc.in_features, len(CLASSES))  # requires_grad=True by default
    return model


def make_loaders(train_size: int, batch_size: int) -> tuple[DataLoader, DataLoader, DataLoader]:
    """Fashion-MNIST loaders: stratified-ish train/val subsets + official test."""
    tfm = transforms.Compose([
        transforms.Resize(64),
        transforms.Grayscale(num_output_channels=3),
        transforms.ToTensor(),
        # ImageNet normalization: the pretrained stem expects it.
        transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
    ])
    root = Path(__file__).parent / "data"
    full_train = datasets.FashionMNIST(root, train=True, download=True, transform=tfm)
    test_set = datasets.FashionMNIST(root, train=False, download=True, transform=tfm)

    # Shuffled index split; with 60k balanced source images a random split
    # stays effectively stratified.
    generator = torch.Generator().manual_seed(SEED)
    perm = torch.randperm(len(full_train), generator=generator).tolist()
    train_idx, val_idx = perm[:train_size], perm[train_size : train_size + 2000]
    loader = lambda ds, shuffle: DataLoader(ds, batch_size=batch_size, shuffle=shuffle, num_workers=2)  # noqa: E731
    return (
        loader(Subset(full_train, train_idx), True),
        loader(Subset(full_train, val_idx), False),
        loader(test_set, False),
    )


@torch.no_grad()
def evaluate(model: nn.Module, loader: DataLoader) -> tuple[float, float, list[int], list[int]]:
    """Return (accuracy, macro F1, y_true, y_pred) over a loader."""
    model.eval()
    y_true: list[int] = []
    y_pred: list[int] = []
    for images, labels in loader:
        logits = model(images)
        y_pred.extend(logits.argmax(dim=1).tolist())
        y_true.extend(labels.tolist())
    accuracy = float(np.mean(np.array(y_true) == np.array(y_pred)))
    macro_f1 = float(f1_score(y_true, y_pred, average="macro"))
    return accuracy, macro_f1, y_true, y_pred


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--train-size", type=int, default=12000)
    parser.add_argument("--batch-size", type=int, default=128)
    parser.add_argument("--lr", type=float, default=3e-4)
    args = parser.parse_args()

    set_seed(SEED)
    train_loader, val_loader, test_loader = make_loaders(args.train_size, args.batch_size)
    model = build_model()
    optimizer = torch.optim.AdamW(
        (p for p in model.parameters() if p.requires_grad), lr=args.lr
    )
    criterion = nn.CrossEntropyLoss()

    history: list[dict] = []
    started = time.time()
    for epoch in range(1, args.epochs + 1):
        model.train()
        epoch_loss = 0.0
        seen = 0
        for step, (images, labels) in enumerate(train_loader, 1):
            optimizer.zero_grad()
            loss = criterion(model(images), labels)
            loss.backward()
            optimizer.step()
            epoch_loss += loss.item() * len(labels)
            seen += len(labels)
            if step % 20 == 0:
                print(f"epoch {epoch} step {step}/{len(train_loader)} loss {loss.item():.4f}", flush=True)
        val_acc, val_f1, _, _ = evaluate(model, val_loader)
        record = {
            "epoch": epoch,
            "train_loss": epoch_loss / seen,
            "val_accuracy": val_acc,
            "val_macro_f1": val_f1,
        }
        history.append(record)
        print(f"epoch {epoch}: {record}", flush=True)

    test_acc, test_f1, y_true, y_pred = evaluate(model, test_loader)
    report = classification_report(y_true, y_pred, target_names=CLASSES, output_dict=True)
    metrics = {
        "dataset": "FashionMNIST (Xiao et al. 2017, MIT license)",
        "model": "resnet18 ImageNet-pretrained, layer4+fc fine-tuned",
        "train_size": args.train_size,
        "epochs": args.epochs,
        "lr": args.lr,
        "batch_size": args.batch_size,
        "hardware": "CPU",
        "training_seconds": round(time.time() - started, 1),
        "history": history,
        "test_accuracy": test_acc,
        "test_macro_f1": test_f1,
        "per_class_f1": {name: round(report[name]["f1-score"], 4) for name in CLASSES},
    }
    Path("metrics.json").write_text(json.dumps(metrics, indent=2))

    Path("checkpoints").mkdir(exist_ok=True)
    torch.save(model.state_dict(), "checkpoints/garment_classifier.pt")

    # Curves: loss and validation accuracy/F1 per epoch.
    plots = Path("plots")
    plots.mkdir(exist_ok=True)
    epochs = [h["epoch"] for h in history]
    plt.figure()
    plt.plot(epochs, [h["train_loss"] for h in history], marker="o")
    plt.xlabel("epoch"); plt.ylabel("train loss"); plt.title("Training loss")
    plt.savefig(plots / "loss.png", dpi=120, bbox_inches="tight")
    plt.figure()
    plt.plot(epochs, [h["val_accuracy"] for h in history], marker="o", label="val accuracy")
    plt.plot(epochs, [h["val_macro_f1"] for h in history], marker="s", label="val macro F1")
    plt.xlabel("epoch"); plt.ylim(0, 1); plt.legend(); plt.title("Validation metrics")
    plt.savefig(plots / "val_metrics.png", dpi=120, bbox_inches="tight")

    print(json.dumps({"test_accuracy": test_acc, "test_macro_f1": test_f1}, indent=2))


if __name__ == "__main__":
    main()
