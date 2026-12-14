// Controllo del JSON che arriva dal form "Organizza un evento".
// Il form fa già gli stessi controlli, ma vanno ripetuti qui:
// chiunque può chiamare la funzione con un JSON scritto a mano.
// Le regole rispecchiano i vincoli (CHECK) delle tabelle in Database/database.sql.

export const TIPI_EVENTO = ['Pranzo', 'Cena', 'Buffet', 'Aperitivo', 'Festa'];
export const UNITA = ['g', 'ml', 'pz', 'cucchiai', 'q.b.'];

// Limiti per evitare richieste enormi (e costi inutili sul modello)
const MAX_INVITATI = 1000;
const MAX_PIETANZE = 20;
const MAX_INGREDIENTI = 40;
const MAX_TESTO = 150;

export interface Ingrediente {
  nome_ingrediente: string;
  quantita_base: number;
  unita_misura: string;
  gia_disponibile: boolean;
  quantita_disponibile: number;
}

export interface Pietanza {
  nome_pietanza: string;
  ha_ricetta_utente: boolean;
  persone_riferimento: number | null;
  ingredienti: Ingrediente[];
}

export interface DatiEvento {
  evento: { tipo_evento: string; totale_invitati: number; numero_bambini: number };
  pietanze: Pietanza[];
}

// Errore con un messaggio da mostrare all'utente (stato HTTP 400)
export class ErroreDati extends Error {}

const intero = (v: unknown) => typeof v === 'number' && Number.isInteger(v);
const numero = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

function testo(v: unknown, cosa: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new ErroreDati(`Manca ${cosa}.`);
  const pulito = v.trim().replace(/\s+/g, ' ');
  if (pulito.length > MAX_TESTO) throw new ErroreDati(`${cosa} è troppo lungo (massimo ${MAX_TESTO} caratteri).`);
  return pulito;
}

// Restituisce i dati puliti, oppure lancia ErroreDati con il primo problema trovato.
// Si ricostruisce un oggetto nuovo campo per campo: eventuali campi extra
// nel JSON ricevuto vengono scartati e non arrivano né al database né al modello.
export function validaEvento(input: unknown): DatiEvento {
  const dati = input as Record<string, any>;
  if (!dati || typeof dati !== 'object') throw new ErroreDati('Il corpo della richiesta deve essere un oggetto JSON.');

  const ev = dati.evento ?? {};
  if (!TIPI_EVENTO.includes(ev.tipo_evento)) {
    throw new ErroreDati(`tipo_evento deve essere uno tra: ${TIPI_EVENTO.join(', ')}.`);
  }
  if (!intero(ev.totale_invitati) || ev.totale_invitati < 1 || ev.totale_invitati > MAX_INVITATI) {
    throw new ErroreDati(`totale_invitati deve essere un numero intero tra 1 e ${MAX_INVITATI}.`);
  }
  const bambini = ev.numero_bambini ?? 0;
  if (!intero(bambini) || bambini < 0 || bambini > ev.totale_invitati) {
    throw new ErroreDati('numero_bambini deve essere un intero tra 0 e il numero totale di invitati.');
  }

  if (!Array.isArray(dati.pietanze) || dati.pietanze.length === 0) {
    throw new ErroreDati('Indica almeno una pietanza.');
  }
  if (dati.pietanze.length > MAX_PIETANZE) {
    throw new ErroreDati(`Puoi indicare al massimo ${MAX_PIETANZE} pietanze.`);
  }

  const pietanze: Pietanza[] = dati.pietanze.map((p: any, i: number) => {
    const nome = testo(p?.nome_pietanza, `il nome della pietanza ${i + 1}`);

    if (p.ha_ricetta_utente !== true) {
      // CASO B del prompt: la ricetta la propone il modello
      return { nome_pietanza: nome, ha_ricetta_utente: false, persone_riferimento: null, ingredienti: [] };
    }

    // CASO A: ricetta dell'utente
    if (!intero(p.persone_riferimento) || p.persone_riferimento < 1 || p.persone_riferimento > MAX_INVITATI) {
      throw new ErroreDati(`"${nome}": persone_riferimento deve essere un numero intero, almeno 1.`);
    }
    if (!Array.isArray(p.ingredienti) || p.ingredienti.length === 0) {
      throw new ErroreDati(`"${nome}": inserisci almeno un ingrediente della ricetta.`);
    }
    if (p.ingredienti.length > MAX_INGREDIENTI) {
      throw new ErroreDati(`"${nome}": al massimo ${MAX_INGREDIENTI} ingredienti.`);
    }

    const visti = new Set<string>(); // nel database un ingrediente compare una volta per pietanza
    const ingredienti: Ingrediente[] = p.ingredienti.map((ing: any) => {
      const nomeIng = testo(ing?.nome_ingrediente, `il nome di un ingrediente di "${nome}"`);
      const chiave = nomeIng.toLowerCase();
      if (visti.has(chiave)) throw new ErroreDati(`"${nome}": l'ingrediente "${nomeIng}" compare due volte.`);
      visti.add(chiave);

      if (!UNITA.includes(ing.unita_misura)) {
        throw new ErroreDati(`"${nomeIng}": unita_misura deve essere una tra: ${UNITA.join(', ')}.`);
      }
      const qb = ing.unita_misura === 'q.b.';
      if (!qb && (!numero(ing.quantita_base) || ing.quantita_base <= 0)) {
        throw new ErroreDati(`"${nomeIng}": quantita_base deve essere maggiore di 0.`);
      }
      const disponibile = ing.gia_disponibile === true;
      if (disponibile && (!numero(ing.quantita_disponibile) || ing.quantita_disponibile < 0)) {
        throw new ErroreDati(`"${nomeIng}": quantita_disponibile deve essere un numero non negativo.`);
      }

      return {
        nome_ingrediente: nomeIng,
        quantita_base: qb ? 0 : ing.quantita_base,
        unita_misura: ing.unita_misura,
        gia_disponibile: disponibile,
        quantita_disponibile: disponibile ? ing.quantita_disponibile : 0,
      };
    });

    return { nome_pietanza: nome, ha_ricetta_utente: true, persone_riferimento: p.persone_riferimento, ingredienti };
  });

  return {
    evento: { tipo_evento: ev.tipo_evento, totale_invitati: ev.totale_invitati, numero_bambini: bambini },
    pietanze,
  };
}
