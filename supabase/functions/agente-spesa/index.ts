// =========================================================
// Edge Function "agente-spesa"
//
// Riceve dal sito il JSON del form "Organizza un evento" e:
//   1. controlla chi sta chiamando (utente collegato)
//   2. controlla i dati ricevuti
//   3. salva evento, pietanze e ingredienti nel database
//      (se l'utente non ha ancora un profilo, lo crea senza chiedere nome e cognome)
//   4. crea la chat dell'evento e salva il messaggio dell'utente
//   5. manda prompt + JSON al modello di IA (Llama, vedi modello.ts)
//   6. salva la risposta del modello nella chat e la restituisce al sito
//
// Se il modello o il salvataggio falliscono, l'evento appena creato viene
// cancellato (insieme a pietanze, ingredienti e chat): così riprovare non
// crea eventi doppi.
//
// Risposta al sito (JSON):
//   200 → { id_evento, id_chat, risposta, modello }   (risposta = testo Markdown)
//   400 → { errore }  dati del form non validi
//   401 → { errore }  utente non collegato
//   502 → { errore, dettaglio }  il modello non ha risposto
//   500 → { errore }  errore di salvataggio
// =========================================================

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { validaEvento, ErroreDati, type DatiEvento } from './validazione.ts';
import { chiediAlModello, messaggioUtente, ErroreModello } from './modello.ts';

// Permette al sito (che sta su un altro indirizzo) di chiamare la funzione
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function rispondi(stato: number, corpo: unknown): Response {
  return new Response(JSON.stringify(corpo), {
    status: stato,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// Chi organizza l'evento: esattamente uno dei tre campi, come vuole
// il vincolo check_organizzatore_esclusivo della tabella evento
type Organizzatore = { id_utente: string } | { id_impresa: string } | { id_centro: string };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return rispondi(405, { errore: 'Usa il metodo POST.' });

  // Client con la chiave service_role: scrive nel database ignorando la RLS.
  // È sicuro perché gira solo sul server e perché gli id dell'organizzatore
  // li calcoliamo noi dal token, non li prendiamo dal JSON del sito.
  // SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY li fornisce Supabase in automatico.
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // ---------- 1. Chi sta chiamando ----------
  const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return rispondi(401, { errore: 'Accesso richiesto.' });
  const { data: datiUtente, error: erroreUtente } = await db.auth.getUser(token);
  const utente = datiUtente?.user;
  if (erroreUtente || !utente) return rispondi(401, { errore: 'Sessione non valida: accedi di nuovo.' });

  // ---------- 2. Controllo dei dati ----------
  let dati: DatiEvento;
  try {
    dati = validaEvento(await req.json());
  } catch (e) {
    if (e instanceof ErroreDati) return rispondi(400, { errore: e.message });
    return rispondi(400, { errore: 'Il corpo della richiesta non è un JSON valido.' });
  }

  let idEvento: string | null = null;
  try {
    // ---------- 3. Chi organizza l'evento ----------
    const organizzatore = await trovaOrganizzatore(db, utente.id);

    // ---------- 4. Salvataggio di evento, pietanze, ingredienti e chat ----------
    idEvento = await salvaEvento(db, dati, organizzatore);
    const idChat = await creaChat(db, idEvento);
    await salvaMessaggio(db, idChat, messaggioUtente(dati), false);

    // ---------- 5. Domanda al modello ----------
    const risposta = await chiediAlModello(dati);

    // ---------- 6. Risposta salvata nella chat e inviata al sito ----------
    await salvaMessaggio(db, idChat, risposta.testo, true);
    return rispondi(200, { id_evento: idEvento, id_chat: idChat, risposta: risposta.testo, modello: risposta.modello });
  } catch (e) {
    console.error('agente-spesa:', e); // visibile in Supabase → Edge Functions → Logs

    // Annulla l'evento a metà: ON DELETE CASCADE cancella anche pietanze, ingredienti della ricetta e chat
    if (idEvento) {
      const { error } = await db.from('evento').delete().eq('id', idEvento);
      if (error) console.error('agente-spesa: pulizia evento non riuscita', error);
    }

    if (e instanceof ErroreModello) {
      return rispondi(502, {
        errore: "L'assistente non è disponibile in questo momento. Riprova tra poco.",
        dettaglio: e.message,
      });
    }
    return rispondi(500, { errore: 'Non è stato possibile salvare l\'evento. Riprova.' });
  }
});

// ---------------------------------------------------------
// Funzioni di supporto per il database
// ---------------------------------------------------------

// Lancia un errore leggibile se una query fallisce
function controlla(errore: { message: string } | null, dove: string) {
  if (errore) throw new Error(`${dove}: ${errore.message}`);
}

// L'utente è un utente fisico, un'impresa o il gestore di un centro?
// Se non è nessuno dei tre, diventa un utente fisico.
async function trovaOrganizzatore(db: SupabaseClient, idUtente: string): Promise<Organizzatore> {
  const fisico = await db.from('utente_fisico').select('id').eq('id', idUtente).maybeSingle();
  controlla(fisico.error, 'lettura utente_fisico');
  if (fisico.data) return { id_utente: idUtente };

  const impresa = await db.from('utente_impresa').select('id').eq('id', idUtente).maybeSingle();
  controlla(impresa.error, 'lettura utente_impresa');
  if (impresa.data) return { id_impresa: idUtente };

  const centro = await db.from('centri').select('id').eq('id_gestore', idUtente).limit(1);
  controlla(centro.error, 'lettura centri');
  if (centro.data?.length) return { id_centro: centro.data[0].id };

  // Nessun profilo: è un utente appena registrato con solo email e password.
  // Il sito non chiede nome e cognome (minimizzazione dei dati, art. 5 GDPR),
  // quindi creiamo la sua riga in utente_fisico con nome e cognome vuoti.
  // Le stringhe vuote servono solo perché database.sql dichiara le due colonne NOT NULL
  // (vedi README: si può togliere il vincolo e lasciarle NULL).
  const nuovo = await db
    .from('utente_fisico')
    .upsert({ id: idUtente, nome: '', cognome: '' }, { onConflict: 'id', ignoreDuplicates: true });
  controlla(nuovo.error, 'creazione utente_fisico');
  return { id_utente: idUtente };
}

async function salvaEvento(db: SupabaseClient, dati: DatiEvento, organizzatore: Organizzatore): Promise<string> {
  const evento = await db
    .from('evento')
    .insert({
      tipo_evento: dati.evento.tipo_evento,
      numero_invitati: dati.evento.totale_invitati,
      numero_bambini: dati.evento.numero_bambini,
      ...organizzatore,
    })
    .select('id')
    .single();
  controlla(evento.error, 'inserimento evento');
  const idEvento: string = evento.data!.id;

  const idIngredienti = new Map<string, string>(); // evita di cercare due volte lo stesso nome

  for (const p of dati.pietanze) {
    const pietanza = await db
      .from('pietanza_evento')
      .insert({
        id_evento: idEvento,
        nome_pietanza: p.nome_pietanza,
        ha_ricetta_utente: p.ha_ricetta_utente,
        persone_riferimento: p.persone_riferimento,
      })
      .select('id')
      .single();
    controlla(pietanza.error, `inserimento pietanza "${p.nome_pietanza}"`);

    // Solo le pietanze con la ricetta dell'utente hanno ingredienti salvati
    if (!p.ingredienti.length) continue;

    const righe = [];
    for (const ing of p.ingredienti) {
      righe.push({
        id_pietanza: pietanza.data!.id,
        id_ingrediente: await idIngrediente(db, ing.nome_ingrediente, idIngredienti),
        quantita_base: ing.quantita_base,
        unita: ing.unita_misura,
        gia_disponibile: ing.gia_disponibile,
        quantita_disponibile: ing.quantita_disponibile,
      });
    }
    const { error } = await db.from('ingrediente_pietanza').insert(righe);
    controlla(error, `inserimento ingredienti di "${p.nome_pietanza}"`);
  }

  return idEvento;
}

// La tabella ingrediente è un elenco comune: se "Rigatoni" esiste già
// (anche scritto "rigatoni") si riusa la stessa riga, altrimenti si crea.
async function idIngrediente(db: SupabaseClient, nome: string, cache: Map<string, string>): Promise<string> {
  const chiave = nome.toLowerCase();
  const giaVisto = cache.get(chiave);
  if (giaVisto) return giaVisto;

  // ilike = confronto senza maiuscole/minuscole; % e _ vanno "neutralizzati"
  const modello = nome.replace(/[\\%_]/g, (c) => '\\' + c);
  const esistente = await db.from('ingrediente').select('id').ilike('nome', modello).limit(1);
  controlla(esistente.error, 'lettura ingrediente');

  let id: string;
  if (esistente.data?.length) {
    id = esistente.data[0].id;
  } else {
    const nuovo = await db.from('ingrediente').insert({ nome }).select('id').single();
    controlla(nuovo.error, `inserimento ingrediente "${nome}"`);
    id = nuovo.data!.id;
  }
  cache.set(chiave, id);
  return id;
}

// Ogni evento ha una sola chat (id_evento è UNIQUE in chat_ia).
// Se un trigger del database l'ha già creata, si usa quella.
async function creaChat(db: SupabaseClient, idEvento: string): Promise<string> {
  const esistente = await db.from('chat_ia').select('id').eq('id_evento', idEvento).maybeSingle();
  controlla(esistente.error, 'lettura chat_ia');
  if (esistente.data) return esistente.data.id;

  const nuova = await db.from('chat_ia').insert({ id_evento: idEvento }).select('id').single();
  controlla(nuova.error, 'inserimento chat_ia');
  return nuova.data!.id;
}

async function salvaMessaggio(db: SupabaseClient, idChat: string, testo: string, daIA: boolean) {
  const { error } = await db.from('messaggio_ia').insert({ id_chat: idChat, testo, inviato_da_ia: daIA });
  controlla(error, 'inserimento messaggio_ia');
}
