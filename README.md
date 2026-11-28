# TRACE

Web app Officina22 per la tracciabilità dei lotti in ingresso e dei lotti di produzione.

## V1
- Registrazione lotti in ingresso
- Creazione lotti di produzione
- Associazione dei lotti di arrivo utilizzati
- Generazione etichette
- Archivio arrivi e produzioni

Progetto separato da Orders NG.

Deployment Vercel inizializzato.

## Backup e archiviazione

La dashboard degli amministratori permette di copiare le foto originali e i dati di tracciabilità per data di ricevimento. La verifica si esegue scegliendo di nuovo lo ZIP dal Mac. Dopo la verifica, la conferma autorizza la rimozione delle sole foto ancora corrispondenti alla copia.

Per il rilascio applicare la migrazione in `supabase/migrations`, distribuire la funzione `trace-backup` nello stesso progetto Supabase e infine distribuire il frontend. La funzione usa le variabili server standard di Supabase e controlla la sessione con Auth. Le migrazioni e la distribuzione della funzione non avviano pulizie.

Per il collaudo su Mac, estrarre lo ZIP di prova nel Finder, disattivare la rete e aprire «Apri archivio.html» con Safari. Cercare un lotto, aprire documento ed etichette prodotto e controllare le lavorazioni e i relativi lotti. Conservare anche lo ZIP originale per la successiva verifica in Trace.
