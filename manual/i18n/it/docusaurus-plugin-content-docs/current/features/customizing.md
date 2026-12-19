---
sidebar_position: 19
title: Personalizzazione e impostazioni
description: Disponi finestre e barre degli strumenti, cambia lingua e tema e trasferisci le impostazioni su un altro computer o tienile sincronizzate.
---

# Personalizzazione e impostazioni

## Finestra delle impostazioni

**Modifica → Impostazioni …** raccoglie tutte le preferenze dell’applicazione in una finestra, con una barra laterale (Generale, Aspetto, Area di lavoro e aggancio, Mouse e tastiera, Macchine e servizi, Estensioni e font) e una ricerca su tutte le sezioni. Le modifiche diventano effettive con **OK**; **Annulla** le scarta, e **Valori predefiniti** ripristina la sezione corrente.

Le impostazioni che hanno anche una voce di menu (lingua, tema, aggancio, griglia e così via) sono gli stessi valori: cambiandole in un punto, cambiano anche nell’altro. Dispositivo, connessione, area di lavoro e fotocamera restano legati al dispositivo e si raggiungono tramite pulsanti.

Oltre a lingua, tema e canale di aggiornamento, le sezioni contengono tra l'altro:

| Sezione | Impostazioni |
|---|---|
| **Generale** | Canale di aggiornamento, **Salvataggio automatico ogni** n minuti (0 = disattivato), tariffa elettrica e valuta per la [stima dell'energia](machine-control.md#energy-and-cost), adozione dell'ordine di taglio dai file LightBurn. |
| **Aspetto** | Tema, dimensioni del testo, dimensione delle icone, font e dimensione predefiniti dello strumento testo; per l'area di lavoro **Area di lavoro scura**, **Dimensione maniglie (px)**, **Mirino a tutto schermo**, **Croce del centro del piano**, **Mostra i livelli di riempimento pieni**, **Antialiasing durante lo zoom** e la **Qualità delle curve**; ripristino di finestre, barre e posizioni dei dialoghi. |
| **Area di lavoro e aggancio** | Aggancio e la sua **Distanza di aggancio (px)** (normale e con Alt), griglia, operazioni booleane; per l'importazione: selezionare, raggruppare o centrare sul piano gli oggetti importati, avvisi sui contenuti saltati, unità DXF e risoluzione SVG quando un file non le indica, la tolleranza di chiusura automatica e se importare i livelli nascosti; per il lavoro il valore predefinito di **Taglia solo la grafica selezionata** e l'origine del lavoro predefinita dei nuovi progetti. |
| **Mouse e tastiera** | Spostare la vista con il tasto destro, **Inverti la direzione dello zoom con la rotellina del mouse**, **Ricorda interruttori strumenti**, **Passa alla selezione dopo il disegno**, i passi dei tasti freccia, la **Tolleranza del clic (px)**, la selezione delle sovrapposizioni e le scorciatoie da tastiera. |
| **Macchine e servizi** | Verifica prima della lavorazione, **Ignora forme esterne** all'area di lavoro nella verifica del progetto, l'overlay della prova di accensione, **Impedisci sospensione durante il funzionamento** (app desktop: disattivato per impostazione predefinita; mantieni attivo il sistema o sistema e schermo mentre un lavoro è in corso o il laser si muove), dispositivi, asse rotante, configurazione del laser, accesso per agenti IA e modalità host. |
| **Estensioni e font** | Download automatico dei font mancanti, il gestore dei font e le estensioni. |

Le nuove impostazioni non cambiano mai da sole il comportamento precedente: con i valori predefiniti KizamuBeam funziona come prima.

I dialoghi il cui contenuto non entra ricevono una maniglia nell'angolo in basso a destra per ingrandirli; ogni dialogo ricorda la propria dimensione. Un doppio clic sulla maniglia ripristina la dimensione predefinita, un doppio clic sulla barra del titolo rende il dialogo alto quanto il suo contenuto.

In **Aspetto → Area di lavoro**, attiva **Mostra punti di inizio laser** per vedere dove il laser si accende per la prima volta lungo ogni contorno o blocco di riempimento pianificato. I punti compaiono sulla tela e nell’anteprima del lavoro. L’opzione è disattivata per impostazione predefinita e non modifica il lavoro.

## Dimensioni del testo {#font-sizes}

In **Modifica → Impostazioni → Aspetto** puoi impostare separatamente le dimensioni del testo per controlli e menu, testi di supporto, valori e output tecnici ed etichette dell’area di lavoro (80%, 100%, 125% o 150%). Solo il campione cambia subito; **OK** applica le dimensioni e **Annulla** le scarta. Scegli il 100% per ripristinare un gruppo oppure usa il pulsante sotto il campione per ripristinarli tutti prima di confermare. Documenti ed esportazioni restano invariati; i tooltip nativi mantengono la dimensione del testo di sistema.

## Lingua e tema

- **Visualizza → Lingua**: italiano, inglese, tedesco, spagnolo o portoghese brasiliano. Per impostazione predefinita segue la lingua del sistema.
- **Visualizza → Tema** (o il pulsante all’estrema destra della barra principale): chiaro o scuro. Per impostazione predefinita segue il sistema.

## Disporre le finestre

Le finestre degli strumenti (Tagli / Livello, Oggetti, Laser, Sposta, Console, Materiale, Fotocamera e altre) si possono disporre liberamente:

- Trascina una scheda sull’intestazione di un’altra scheda per raggruppare le finestre come schede.
- Trascinala sul bordo superiore o inferiore di un gruppo per metterla sopra o sotto.
- Trascinala sul bordo sinistro, accanto alla barra Strumenti, per agganciarla a sinistra.
- Trascinala sull’area di lavoro per farne una finestra mobile. ⇥ o un doppio clic sulla sua intestazione la riaggancia.

I divisori tra le finestre si possono trascinare. ▾ o un doppio clic su un’intestazione comprime un gruppo, × su una scheda nasconde la finestra. Il menu **Finestra** mostra e nasconde tutte le finestre e le barre.

## Barre degli strumenti

Apri **Finestra → Barre degli strumenti**, oppure fai clic destro sulla cornice di una barra, per personalizzare le barre esistenti: aggiungi o rimuovi gli elementi disponibili, riordinali, inserisci separatori e scegli la dimensione delle icone. Anche le barre delle modifiche numeriche e del testo usano questo sistema di disposizione; i campi modificano sempre gli stessi valori delle funzioni.

Trascina la maniglia di una barra per spostarla, agganciarla a uno dei quattro bordi o lasciarla libera dentro l'app. Il bordo determina l'orientamento: orizzontale in alto/in basso, verticale ai lati. Le barre libere mantengono l'ultimo orientamento. Rilascia vicino al confine tra due righe per inserire una nuova riga. Nella finestra di personalizzazione regola il numero di righe o colonne interne; il contenuto che non entra scorre internamente. Le altre barre e l'area di lavoro raggiungono la nuova posizione in 150 ms, salvo quando è attiva la riduzione del movimento.

I gruppi di pulsanti occupano un posto. Il pulsante principale esegue l'azione corrente; apri il gruppo con ▾, clic destro o tenendo premuto il pulsante principale per **350 ms**. Trascina la maniglia del gruppo aperto per staccarlo. Il gruppo staccato e la sorgente condividono la scelta corrente; riaprirlo porta in primo piano il gruppo esistente. La sua **×** lo riporta nella barra sorgente. Nascondere la barra sorgente nasconde anche i gruppi staccati; mostrarla li ripristina.

**Blocca disposizione delle barre** impedisce modifiche alla disposizione ed è salvato globalmente (disattivato all'inizio). Un rilascio completato viene salvato subito. **Esc**, perdita del focus della finestra o annullamento del puntatore annullano spostamento o distacco senza salvare.

- **Ripristina disposizione delle barre** ripristina posizioni, orientamento, righe/colonne e visibilità e riporta i gruppi staccati alla sorgente, mantenendo contenuti e dimensioni delle icone. Non elimina i valori numerici, del testo o delle altre funzioni.
- **Ripristina tutti i contenuti** ripristina contenuti integrati e scelte dei gruppi, mantenendo barre/gruppi personalizzati, posizioni e dimensioni delle icone. **Ripristina predefiniti** ripristina il contenuto della barra selezionata e i membri originali dei suoi gruppi integrati. I gruppi condivisi si aggiornano in tutte le barre che li usano.

Nella finestra di personalizzazione puoi creare, rinominare o eliminare le tue barre; le barre integrate non sono eliminabili. Rientra un'azione sotto quella precedente per creare un gruppo di pulsanti piatto. I gruppi integrati e personalizzati consentono le stesse modifiche ai membri: aggiungere/rimuovere, rientrare/sporgere e riordinare. Le sezioni con campi delle funzioni non sono gruppi di azioni. Le barre libere restano dentro l'app, non in finestre separate del sistema operativo. Non sono inclusi profili dell'area di lavoro né una riprogettazione di icone o font.

**Finestra → Ripristina finestre e barre degli strumenti** ripristina la disposizione iniziale.

## Mouse e tastiera

Zoom con la rotellina del mouse, spostamento della vista con la barra spaziatrice o il tasto centrale. Lo spostamento trascinando con il tasto destro si attiva in **Modifica → Impostazioni → Mouse e tastiera**. Tutti i tasti sono in [Scorciatoie da tastiera](../reference/keyboard-shortcuts.md).

## Trasferire le impostazioni su un altro computer

**File → Trasferisci impostazioni …** esporta impostazioni, dispositivi, libreria dei materiali, libreria, modelli, estensioni e disposizione dell’interfaccia (ognuno selezionabile) in un unico file `.kzs`. Conservalo come backup o importalo su un altro computer, scegliendo se unire o sostituire. Le calibrazioni della fotocamera sono incluse solo se le scegli.

## Tenere sincronizzati i computer

L’app desktop può anche sincronizzare queste impostazioni **tramite una cartella** a tua scelta, come iCloud Drive, Dropbox, Nextcloud, OneDrive o un disco di rete. Ogni computer scrive solo il proprio file nella sottocartella “KizamuBeam”, così non nascono copie in conflitto. Per ogni voce vince la modifica più recente, e anche le eliminazioni vengono sincronizzate.

## Aggiornamenti

L’app desktop cerca nuove versioni e propone di installarle. In **Modifica → Impostazioni → Generale → Canale di aggiornamento** scegli **Stabile** o **Beta** (incluse versioni preliminari).
