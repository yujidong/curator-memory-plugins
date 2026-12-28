# NLI sidecar —— curator LLR 引擎的 NLI 观测后端(架构 §4.3 方案 B)。
#
# 与 DEG(FreeEnergyCognition)数值同源:同一模型 cross-encoder/nli-deberta-v3-large、
# HF transformers 原模型、fp32。标签映射在启动时从 model.config.id2label 解析一次,
# 随每个响应返回 —— 客户端(TS toNliProbs)用它构造 NliProbs,全链路禁止裸读数组下标
# (DEG 移植陷阱:nli.ts 注释)。
#
# 用法: python server.py [--port 8765] [--device cuda]
#   GET  /health → {ok, model, device, labelIndex}
#   POST /probs  {"premise": str, "hypotheses": [str]} →
#                {"probs": [[P(c),P(n),P(e)], ...], "labelIndex": {...}}
#   probs 行序与 hypotheses 一致;softmax over 3 类,fp32。
#
# 纪律:模型 id 与加载方式是仪器的一部分——变更记 curator/DEVIATIONS.md。

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from transformers import AutoModelForSequenceClassification, AutoTokenizer

MODEL_ID = "cross-encoder/nli-deberta-v3-large"


def load(model_id: str, device: str):
    tok = AutoTokenizer.from_pretrained(model_id)
    model = AutoModelForSequenceClassification.from_pretrained(model_id, torch_dtype=torch.float32)
    model.to(device)
    model.eval()
    # cross-encoder/nli-deberta-v3-large id2label: {0: contradiction, 1: entailment, 2: neutral}
    label_index = {}
    for idx, label in model.config.id2label.items():
        key = label.lower().split(".")[-1].strip()
        if key in ("contradiction", "contradict"):
            label_index["contradict"] = int(idx)
        elif key == "entailment":
            label_index["entail"] = int(idx)
        elif key == "neutral":
            label_index["neutral"] = int(idx)
    if len(label_index) != 3:
        raise RuntimeError(f"unexpected label set: {model.config.id2label}")
    return tok, model, label_index


class State:
    def __init__(self, model_id: str, device: str):
        self.tok, self.model, self.label_index = load(model_id, device)
        self.device = device
        self.lock = threading.Lock()  # GPU 推理串行化
        self.calls = 0
        self.pairs = 0


STATE: State | None = None


@torch.inference_mode()
def infer(premise: str, hypotheses: list[str]) -> list[list[float]]:
    assert STATE is not None
    pairs = [(premise, h) for h in hypotheses]
    enc = STATE.tok(
        [p for p, _ in pairs],
        [h for _, h in pairs],
        return_tensors="pt",
        padding=True,
        truncation="longest_first",
        max_length=512,
    ).to(STATE.device)
    with STATE.lock:
        logits = STATE.model(**enc).logits
        probs = torch.softmax(logits, dim=-1).cpu().tolist()
        STATE.calls += 1
        STATE.pairs += len(pairs)
    return probs


class Handler(BaseHTTPRequestHandler):
    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802 (http.server 约定)
        if self.path == "/health":
            self._json(200, {
                "ok": True, "model": MODEL_ID, "device": STATE.device,
                "labelIndex": STATE.label_index,
                "calls": STATE.calls, "pairs": STATE.pairs,
            })
        else:
            self._json(404, {"ok": False})

    def do_POST(self):  # noqa: N802
        if self.path != "/probs":
            self._json(404, {"ok": False})
            return
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n).decode("utf-8"))
            premise = str(req["premise"])
            hyps = [str(h) for h in req["hypotheses"]]
            if not premise or not hyps:
                raise ValueError("premise/hypotheses 不能为空")
            t0 = time.perf_counter()
            probs = infer(premise, hyps)
            dt = (time.perf_counter() - t0) * 1000
            self._json(200, {"probs": probs, "labelIndex": STATE.label_index, "ms": round(dt, 2)})
        except Exception as e:  # noqa: BLE001 (边界层兜底,回 4xx)
            self._json(400, {"ok": False, "error": str(e)})

    def log_message(self, fmt, *args):  # 静默访问日志,保留错误
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    ap.add_argument("--model", default=MODEL_ID)
    args = ap.parse_args()
    global STATE
    t0 = time.perf_counter()
    STATE = State(args.model, args.device)
    print(f"[nli-sidecar] {args.model} on {args.device} "
          f"(load {time.perf_counter() - t0:.1f}s, labels={STATE.label_index})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
