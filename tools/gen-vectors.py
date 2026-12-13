#!/usr/bin/env python3
"""
Generate EIP-191 personal_sign test vectors for tests/crypto.test.js.

Every key is freshly random (secrets.token_bytes); no real key is ever used.
Reference implementation: eth_account 0.13.4,
    Account.sign_message(encode_defunct(text=msg), key)

Usage:
    python3 tools/gen-vectors.py            # writes tests/fixtures/crypto-vectors.json
    python3 tools/gen-vectors.py --count 40
"""
import argparse
import json
import secrets
from pathlib import Path

import eth_account
from eth_account import Account
from eth_account.messages import encode_defunct
from eth_utils import keccak

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests" / "fixtures" / "crypto-vectors.json"

# Fixed message corpus covering the cases the brief asks for, plus random ones below.
MESSAGES = [
    "hello",
    "a",                                     # shortest non-empty
    " ",                                     # whitespace only
    "0",                                     # numeric-looking
    "\n",                                    # newline only
    "Sign in to DIMO: challenge 3f9c2a1b-7e4d-4c11-9a0e-55aa77bb99cc",
    # A DIMO-style SIWE challenge (multi-line, ASCII). Address is a dummy test address.
    "http://localhost:3000 wants you to sign in with your Ethereum account:\n"
    "0x1111111111111111111111111111111111111111\n\n"
    "Sign in to DIMO\n\n"
    "URI: http://localhost:3000\nVersion: 1\nChain ID: 1\nNonce: abc123XYZ\n"
    "Issued At: 2026-12-13T15:00:00Z",
    "line one\nline two\r\nline three\ttabbed",
    "café crème brûlée, naïve façade, Ångström, Øresund",  # accented Latin
    "Grüße aus Köln — „Zitat“ … ±½ °F",
    "日本語のメッセージ：こんにちは世界",                       # CJK (3-byte UTF-8)
    "中文测试，汉字。한국어 테스트",
    "emoji 🚗💨 ⛽ 🔧 👍🏽 🇺🇸",                              # 4-byte UTF-8, ZWJ-free flags/skin tone
    "family 👨‍👩‍👧‍👦 zwj sequence",
    "mixed: ASCII + é + 中 + 🚀\nsecond line ✓\nthird",
    "Ελληνικά, русский, עברית, العربية",
    "x" * 1000,                              # long; length prefix has 4 digits
    "\x00\x01\x7f control bytes",
    "1234567890" * 10,                       # 100 chars, length prefix "100"
    "trailing spaces   \n\n",
]

ALPHABET = (
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 \n\t.,:;!?-_/"
    "éèüñçø日本中文한국🚗💨⛽🔧✓—"
)


def random_message(n):
    return "".join(secrets.choice(ALPHABET) for _ in range(n))


def random_key():
    while True:
        k = secrets.token_bytes(32)
        # Valid secp256k1 scalar: 1 <= k < n
        n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
        if 0 < int.from_bytes(k, "big") < n:
            return "0x" + k.hex()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--count", type=int, default=32, help="total vectors (>= len(MESSAGES))")
    args = ap.parse_args()

    messages = list(MESSAGES)
    while len(messages) < args.count:
        messages.append(random_message(secrets.randbelow(200) + 1))

    vectors = []
    for i, msg in enumerate(messages):
        key = random_key()
        signed = Account.sign_message(encode_defunct(text=msg), key)
        sig = signed.signature.hex()
        if not sig.startswith("0x"):
            sig = "0x" + sig
        vectors.append({
            # Half the keys keep the 0x prefix, half drop it, to exercise prefix stripping.
            "privateKey": key if i % 2 == 0 else key[2:],
            "address": Account.from_key(key).address,
            "message": msg,
            "utf8Length": len(msg.encode("utf-8")),
            "messageKeccak": keccak(text=msg).hex().removeprefix("0x"),
            "signature": sig.lower(),
            "v": signed.v,
        })

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "generator": "tools/gen-vectors.py",
        "reference": f"eth_account {eth_account.__version__}: "
                     "Account.sign_message(encode_defunct(text=msg), key)",
        "note": "Throwaway random keys generated for tests only. Not real keys.",
        "vectors": vectors,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(vectors)} vectors to {OUT}")


if __name__ == "__main__":
    main()
