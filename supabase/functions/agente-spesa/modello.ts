// Chiamata al modello di intelligenza artificiale: Llama (Meta).
//
// Meta non offre un'API propria per Llama: il modello si usa tramite un
// servizio che lo ospita. Questa funzione usa il formato "chat completions"
// (compatibile OpenAI), lo stesso di OpenRouter, DeepInfra, Together AI e altri.
// Predefinito: OpenRouter con Llama 4 Maverick.
//
// Segreti da impostare in Supabase:
//   LLAMA_API_KEY  → la chiave del servizio scelto (obbligatoria)
//   LLAMA_MODEL    → per cambiare modello (facoltativo)
//                    es. "meta-llama/llama-3.3-70b-instruct" per Llama 3.3
//   LLAMA_API_URL  → per cambiare servizio (facoltativo)
// La chiave resta sul server: il browser non la vede mai.

import { SYSTEM_PROMPT } from './prompt.ts';
import type { DatiEvento } from './validazione.ts';

const URL_PREDEFINITO = 'https://openrouter.ai/api/v1/chat/completions';
const MODELLO_PREDEFINITO = 'meta-llama/llama-4-maverick';

const TIMEOUT_MS = 90_000;  // oltre 90 secondi la richiesta viene annullata
const MAX_TOKEN_RISPOSTA = 4096;
const TEMPERATURA = 0.2;    // bassa: per calcoli di dosi servono risposte stabili, non creative

// Errore del modello: diventa una risposta HTTP 502 per il sito
export class ErroreModello extends Error {}

export interface RispostaModello {
  testo: string;   // risposta in Markdown (riepilogo, pietanze, lista della spesa)
  modello: string; // nome del modello usato, utile per la documentazione
}

// Il messaggio dell'utente: i dati dell'evento in JSON, come chiede il prompt
export function messaggioUtente(dati: DatiEvento): string {
  return 'Ecco i dati dell\'evento in formato JSON:\n\n```json\n' + JSON.stringify(dati, null, 2) + '\n```';
}

export async function chiediAlModello(dati: DatiEvento): Promise<RispostaModello> {
  const chiave = Deno.env.get('LLAMA_API_KEY');
  if (!chiave) throw new ErroreModello('Manca il segreto LLAMA_API_KEY.');
  const url = Deno.env.get('LLAMA_API_URL') || URL_PREDEFINITO;
  const modello = Deno.env.get('LLAMA_MODEL') || MODELLO_PREDEFINITO;

  let risposta: Response;
  try {
    risposta = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${chiave}`,
        'X-Title': 'Food Rescue Agent', // facoltativo: nome dell'app nelle statistiche di OpenRouter
      },
      body: JSON.stringify({
        model: modello,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: messaggioUtente(dati) },
        ],
        temperature: TEMPERATURA,
        max_tokens: MAX_TOKEN_RISPOSTA,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const scaduto = e instanceof DOMException && e.name === 'TimeoutError';
    throw new ErroreModello(scaduto ? 'Il modello non ha risposto entro 90 secondi.' : `Servizio del modello non raggiungibile: ${e}`);
  }

  const corpo = await risposta.json().catch(() => ({}));
  if (!risposta.ok) {
    throw new ErroreModello(`Il servizio del modello ha risposto con errore ${risposta.status}: ${corpo?.error?.message ?? 'nessun dettaglio'}`);
  }

  const testo = String(corpo?.choices?.[0]?.message?.content ?? '').trim();
  if (!testo) throw new ErroreModello('Il modello ha restituito una risposta vuota.');
  return { testo, modello: corpo.model || modello };
}
