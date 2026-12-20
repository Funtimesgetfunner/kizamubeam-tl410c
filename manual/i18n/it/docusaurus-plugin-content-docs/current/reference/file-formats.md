---
sidebar_position: 2
title: Formati di file
description: Quali file KizamuBeam apre, importa ed esporta.
---

# Formati di file

## Importazione

**File → Importa** (Ctrl+I), trascinando dal gestore file o incollando con Ctrl+V.

| Formato | Note |
|---|---|
| Immagini: PNG, JPG, BMP, GIF, WebP, TIFF | Dimensioni dalla risoluzione del file (254 DPI se non indicata). TIFF a più pagine: prima pagina. |
| SVG | Percorsi, forme di base, trasformazioni, immagini incorporate. I testi vengono ignorati; convertili in percorsi prima di salvare l’SVG. |
| DXF | Linee, polilinee con archi, cerchi, archi, ellissi, spline e blocchi. Unità dal file. |
| PDF | I percorsi restano curve, i colori vengono assegnati ai livelli, immagini incorporate e testo (come contorni). Ogni pagina finisce su una pagina di progetto propria. |
| Adobe Illustrator (`.ai`) | File da Illustrator 9 in poi (contengono una versione PDF); importati come PDF. |
| Progetti LightBurn (`.lbrn2`) | Forme, immagini, gruppi e impostazioni dei livelli. **File → Apri** crea un nuovo progetto, **Importa** inserisce in quello attuale. |
| Lavori Ruida (`.rd`) | File binari Ruida (`0x88`, `0x11`, `0x38`): percorsi vettoriali, velocità, potenza min/max e assistenza aria dei livelli. |
| Lavori TopWisdom (`.out`) | File TopWisdom con codifica XOR: l'importazione inserisce un rettangolo dalle dimensioni del lavoro. |
| Progetti RDWorks (`.rld`) | Progetti di RDWorks V8: livelli con colore, uscita, velocità, potenza e interlinea; percorsi, immagini, testo come contorni e gruppi. Nuovo, non ancora verificato con molti file reali. |
| Modelli 3D: STL, OBJ | Diventano un modello a strati o a costole fatto di parti piane. |

## Esportazione

**File → Esporta**, anche come pulsanti nella barra principale.

| Formato | Note |
|---|---|
| SVG | Pagina attuale, con immagini |
| DXF | Pagina attuale, un layer DXF per ogni livello di KizamuBeam, curve come spline esatte. Le immagini non possono entrare nel DXF. |
| PDF | Tutte le pagine in scala 1:1 del piano (o adattate al contenuto, A4, A3, Letter), un livello PDF per ogni livello di KizamuBeam, immagini incorporate, testo come contorni o come testo vero con il font incorporato |
| Adobe Illustrator (`.ai`) | Lo stesso file compatibile PDF; si apre in Illustrator, Inkscape e Affinity; più pagine affiancate come tavole da disegno |
| G-code (`.gcode`, `.nc`) | **Laser → Salva GCode …** per il dispositivo selezionato |
| Ruida (`.rd`) | **Laser → Salva .rd …** quando è selezionato un dispositivo Ruida |
| TopWisdom (`.out`) | **Laser → Salva .out …** quando è selezionato un dispositivo TopWisdom. Start resta disabilitato. |
| PNG | **Salva bitmap elaborato …**: un’immagine esattamente come verrebbe incisa |

I testi vengono esportati come contorni.

## File propri di KizamuBeam

| Estensione | Contenuto |
|---|---|
| `.kzb` | Progetto (i vecchi file `.lwk` si aprono ancora) |
| `.kzt` | Modello con parametri |
| `.kzm` | Libreria materiali (si possono importare anche i vecchi file `.lwm` e le librerie LightBurn `.clb`) |
| `.kza` | Elemento della libreria (motivo, immagine, elemento grafico) |
| `.kzp` | Pacchetto di estensione, vedi [Estensioni](../extensions/index.md) |
| `.kzb-camera` | Calibrazione della fotocamera |
