---
sidebar_position: 3
title: Machine compatibility
description: Which lasers and controllers work with KizamuBeam.
---

# Machine compatibility

KizamuBeam talks directly to the controller of your laser and sends G-code or binary Ruida `.rd` jobs. It works with most diode lasers and CO₂ lasers whose controller runs one of these firmwares:

| Firmware | Connection | Notes |
|---|---|---|
| **FluidNC** | USB, Wi-Fi (Telnet, WebSocket) | Configuration editor, jobs from the controller’s SD card or flash, network search |
| **GRBL 1.1** | USB, Wi-Fi where the controller offers it | Real-time status and overrides |
| **grblHAL** | USB, network | Like GRBL |
| **Marlin** | USB | Sent line by line; position via M114 |
| **Smoothieware** | USB | Sent line by line; power from 0 to 1 |
| **xTool (USB)** | USB | xTool D1 family; detected by the setup wizard. Status is read only while idle, so the job counts as finished when the last line is accepted. Not yet tested on hardware |
| **Ruida DSP** | Network (UDP 50200/50207), USB serial, `.rd` file export | RDC6442G/S, RDC6445G, RDC6332G, KT332N and compatible CO₂ controllers; binary `.rd` export/import, direct job streaming, saving named jobs to controller memory, framing and jogging |
| **TopWisdom TL-410C** | USB serial (19200 8N1), `.out` file export | Connect, status, jog, move, laser-free frame and stop. **Start is disabled** (no tube fire). Save `.out` and save to the controller still write the job. A virtual TL-410C port is available for testing. |

Rotary attachments (roller or chuck, on the Y port or as a separate axis), a motorized Z axis and air assist are supported.

## Device templates

When you create a device, templates for common lasers fill in the work area and settings, for example Swiitol, Ortur, Atomstack, Sculpfun, xTool, Creality Falcon, Two Trees, Longer, Comgrow, Snapmaker, OMTech and Ruida. For any other laser, choose the generic template for its controller. The [setup wizard](../getting-started/connect-laser.md) then reads the real values from the machine.

## Not supported (yet)

- **Other DSP controllers** (such as Trocen/AWC or Leetro): not supported yet.
- **Galvo lasers**: not supported.
- **Lasers with proprietary protocols**, such as some xTool models that only talk over the manufacturer’s network protocol.

## Tested by users

Reports from real machines help others. Tell us on [Discord](https://discord.gg/SSr8VHh7EJ) or in a [GitHub issue](https://github.com/KizamuBeam/kizamubeam/issues) which laser you use with KizamuBeam and how well it works.
