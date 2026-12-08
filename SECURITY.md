# Security Policy

## Supported Versions

| Version | Supported              |
|---------|------------------------|
| 3.x     | Yes                    |
| 2.x     | Yes (transitional)     |
| 1.x     | No                     |
| 0.x     | No                     |

## Threat Model

style-dataset-lab is a **local-only** visual dataset factory. It connects to a ComfyUI server running on `localhost:8188` and does not make any external network calls.

**Attack surface:**

- **ComfyUI server** listens on localhost only. If exposed to a network, an attacker could inject workflow payloads. Keep the default localhost binding.
- **Untrusted model weights** (`.safetensors`, `.ckpt`, `.pth`, `.bin`) loaded by ComfyUI could contain malicious pickle payloads. Only load weights from sources you trust.
- **No telemetry.** This tool collects no usage data and makes no outbound requests beyond the local ComfyUI API.
- **No authentication.** The local ComfyUI API has no auth layer. This is acceptable for localhost but dangerous if network-exposed.

## Reporting a Vulnerability

If you discover a security vulnerability in this project, please report it responsibly.

**Preferred:** Open a [private Security Advisory](https://github.com/mcp-tool-shop-org/style-dataset-lab/security/advisories/new) on GitHub.

**Alternative:** Email `64996768+mcp-tool-shop@users.noreply.github.com`

**Response timeline:**
- Acknowledgment within **48 hours**
- Triage and severity assessment within **7 days**
- Fix, mitigation, or coordinated disclosure within **90 days**

Please do not open public issues for security vulnerabilities.
