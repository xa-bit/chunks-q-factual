# GSP-RM hang (heartbeat/RPC timeouts, Xid 119/175/120) under or after sustained compute on RTX 4090; resolved by proprietary module with `NVreg_EnableGpuFirmware=0`

## Description

On a GeForce RTX 4090 (AD102), the GSP firmware stops responding under sustained CUDA compute
load, or right after a heavy compute window ends — typically at the first control-plane accesses
after the load (repeated `nvidia-smi` queries, desktop compositor activity). The failure is
confined to the GSP control path; the compute itself always completes with zero errors. Every
occurrence ends in a full GPU lock that requires a hard power cycle.

It reproduces on two open-kernel-module driver generations (595.91.07, 615.71.09) and does **not**
occur on the proprietary 610.43.02 module with `NVreg_EnableGpuFirmware=0`.

## Environment

| Item | Value |
|---|---|
| GPU | NVIDIA GeForce RTX 4090 |
| OS | Ubuntu 26.04 |
| Kernel | 7.0.0-38-generic |
| CUDA | 13.0 |
| Secure Boot | Enabled |
| IOMMU | AMD-Vi at kernel defaults |
| Failing drivers | 595.91.07-open, 615.71.09-open (Ubuntu archive packages) |
| Working driver | 610.43.02-proprietary + `NVreg_EnableGpuFirmware=0` |

## Steps to reproduce

1. Boot with driver **595.91.07-open** or **615.71.09-open**.
2. Apply a sustained tensor-core load. Compute and VRAM data integrity pass cleanly:
   ```bash
   git clone https://github.com/wilicc/gpu-burn && cd gpu-burn && make
   ./gpu_burn -tc 300
   # 300 s, ~130 TFLOPS FP16, errors: 0 throughout, 431–439 W, 75–77 °C
   ```
3. Immediately after the burn completes, hit the control plane:
   ```bash
   nvidia-smi --query-gpu=power.draw,utilization.gpu,temperature.gpu --format=csv,noheader
   # repeat 3–5 times
   ```
4. → GSP stops answering RPCs; the GPU locks; hard power cycle required.

The same failure first appeared under real inference load (llama.cpp `llama-server`, 27B model):
the server hung mid-serving and the whole card locked up.

## Observed behavior

Verbatim `journalctl` excerpts, driver 615.71.09-open, seconds after `gpu_burn -tc 300` finished
with `errors: 0`:

```text
NVRM: _kgspIsHeartbeatTimedOut: LibOS heartbeat timed out, currentTimeMs 1940469362 heartbeat 1940424003 diff 45359 timeout 5200
NVRM: _kgspLogGspTimeout: *** GSP Timeout: GSP-RM is slow (origin=RPC) ***
NVRM: kgspPrintGspBinBuildId_IMPL: GSP bin buildId: fa3de1ff30e1a8c99f84eb74a32b80d462c3703b
NVRM: Xid (PCI:0000:01:00): 119, Timeout after 45s of waiting for RPC response from GPU0 GSP! Expected function 76 (GSP_RM_CONTROL) sequence 8575
NVRM: GPU0 RPC history (CPU -> GSP):
NVRM:      0    76   GSP_RM_CONTROL   8575 0x000000002080a61d 0x000000000000000c ... y
NVRM: krcWatchdog_IMPL: RC watchdog: GPU is probably locked!  Notify Timeout Seconds: 7   (repeats every ~7 s)
```

Other occurrences:

```text
# 595.91.07-open, llama-server inference:
NVRM: Xid (PCI:0000:01:00): 175, pid=6638, name=llama-server, Timeout after 30s of waiting for RPC response from GPU0 GSP! Expected function 76 (GSP_RM_CONTROL)
INFO: task llama-server:6638 blocked for more than 122 seconds.

# 615.71.09-open, desktop compositor as victim after heavy load:
NVRM: Xid (PCI:0000:01:00): 120, GSP task panic: unknown error (0) @ pc:0x1002dc8
NVRM: Xid (PCI:0000:01:00): 154, GPU recovery action changed from 0x0 (None) to 0x1 (GPU Reset Required)
NVRM: Xid (PCI:0000:01:00): 16, Head 00000003   (repeats — display engine fails → screen loss)
NVRM: Xid (PCI:0000:01:00): 175, pid=3090, name=gnome-shell, GPU memory subsystem timeout (type 1) detected
```

All occurrences end with repeated `RC watchdog: GPU is probably locked!` and require a hard power
cycle.

## Ruled out

- **Compute cores / VRAM data integrity**: gpu-burn FP32 (~51 TFLOPS) and FP16 tensor (~130 TFLOPS)
  at 90% VRAM occupancy, 431–439 W, 75–77 °C — 0 compare errors across multiple runs.
- **Application layer** (llama.cpp / custom inference pipeline): the deterministic repro involves
  no application beyond gpu-burn and nvidia-smi.
- **Driver branch vintage**: 595 and 615 open modules fail identically.

## Workaround (verified)

Use the **proprietary** kernel module with GSP firmware disabled:

```bash
sudo apt install nvidia-driver-610        # proprietary variant
echo 'options nvidia NVreg_EnableGpuFirmware=0' | sudo tee /etc/modprobe.d/nvidia-nogsp.conf
sudo update-initramfs -u && sudo reboot

# verify — both must hold:
cat /proc/driver/nvidia/version | grep -v Open          # must NOT say "Open Kernel Module"
nvidia-smi -q | grep -i "GSP Firmware"                  # must say N/A
```

After this change the identical repro sequence passes with 0 Xid, with no measurable compute
performance change.

Note: with the **open** module, `NVreg_EnableGpuFirmware=0` is silently ignored —
`/proc/driver/nvidia/params` reports `EnableGpuFirmware: 0` while `nvidia-smi -q` still shows
`GSP Firmware Version: <driver version>` and GSP-RM keeps running (and subsequently hangs).

## Requests

1. Investigate the GSP-RM hang (LibOS heartbeat loss / RPC starvation) on AD102 in open modules
   595/615, particularly at heavy-compute → control-plane transitions.
2. Make the open module either honor or reject `NVreg_EnableGpuFirmware=0` instead of silently
   continuing with GSP-RM while params reports the requested value.

A full `nvidia-bug-report.sh` archive is available on request.
