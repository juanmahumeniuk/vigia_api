// Notificaciones push vía Firebase Cloud Messaging (FCM) para alertas SOS y
// mensajes del chat con la app cerrada.
// Sigue el mismo patrón que mail.ts: sin credenciales en .env, los avisos quedan
// en `bandejaPush` / `bandejaPushChat` y en la consola para poder probar y
// desarrollar sin Firebase.
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { config } from './config.ts';
import { db } from './db/index.ts';
import { dispositivosPush, vecinos } from './db/schema.ts';

export type AvisoPushAlerta = {
    alertaId: number;
    vecinoNombre: string;
    manzana: string;
    tokens: string[];
};

export type AvisoPushChat = {
    mensajeId: number;
    autorNombre: string;
    texto: string | null;
    tieneFoto: boolean;
    tokens: string[];
};

/** Sin credenciales Firebase (desarrollo y tests) los push quedan acá y en la consola. */
export const bandejaPush: AvisoPushAlerta[] = [];
export const bandejaPushChat: AvisoPushChat[] = [];

const CODIGOS_TOKEN_INVALIDO = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
    'messaging/installation-id-not-registered',
]);

// Firebase Installation IDs (FID, `register()`/`onRegistered`) son siempre 22 caracteres base64url;
// los tokens FCM clásicos (`getToken()`) superan los 100 caracteres. `sendEachForMulticast` exige
// enviar cada tipo en su campo (`fids` vs `tokens`).
const ES_FID = /^[A-Za-z0-9_-]{22}$/;

let mensajeria: Messaging | null = null;
if (config.firebase) {
    const app =
        getApps()[0] ??
        initializeApp({
            credential: cert({
                projectId: config.firebase.projectId,
                clientEmail: config.firebase.clientEmail,
                privateKey: config.firebase.privateKey,
            }),
        });
    mensajeria = getMessaging(app);
}

/** Tokens FCM de los vecinos activos menos [vecinoId] (el que disparó el SOS o escribió en el chat). */
export async function tokensDeLosDemas(vecinoId: number): Promise<string[]> {
    const filas = await db
        .select({ token: dispositivosPush.token })
        .from(dispositivosPush)
        .innerJoin(vecinos, eq(vecinos.id, dispositivosPush.vecinoId))
        .where(and(eq(vecinos.activo, true), ne(vecinos.id, vecinoId)));
    return filas.map((f) => f.token);
}

type PayloadMulticast = {
    notification: { title: string; body: string };
    data: Record<string, string>;
    android: {
        priority: 'high' | 'normal';
        notification: {
            channelId: string;
            tag: string;
            sound: string;
        };
    };
};

async function enviarLotesFcm(destinos: string[], base: PayloadMulticast): Promise<void> {
    if (!mensajeria || destinos.length === 0) return;

    const invalidos: string[] = [];

    for (let i = 0; i < destinos.length; i += 500) {
        const lote = destinos.slice(i, i + 500);
        const fids = lote.filter((t) => ES_FID.test(t));
        const tokens = lote.filter((t) => !ES_FID.test(t));
        const ordenados = [...tokens, ...fids];
        const respuesta =
            tokens.length > 0
                ? await mensajeria.sendEachForMulticast({
                      ...base,
                      tokens,
                      ...(fids.length > 0 ? { fids } : {}),
                  })
                : await mensajeria.sendEachForMulticast({ ...base, fids });
        respuesta.responses.forEach((r, idx) => {
            if (!r.success && r.error) {
                if (CODIGOS_TOKEN_INVALIDO.has(r.error.code)) {
                    invalidos.push(ordenados[idx]!);
                } else if (process.env.NODE_ENV !== 'test') {
                    console.error('[push] error FCM por dispositivo:', r.error.code, r.error.message);
                }
            }
        });
    }

    if (invalidos.length > 0) {
        await db.delete(dispositivosPush).where(inArray(dispositivosPush.token, invalidos));
    }
}

/**
 * Envía el push de alerta SOS a los tokens indicados (en lotes de 500, límite de FCM).
 * Si FCM informa tokens vencidos o desinstalados, los borra de `dispositivos_push`.
 */
export async function enviarPushAlerta(aviso: AvisoPushAlerta): Promise<void> {
    if (aviso.tokens.length === 0) return;

    if (!mensajeria) {
        bandejaPush.push(aviso);
        if (process.env.NODE_ENV !== 'test') {
            console.log(
                `[push] (sin Firebase) alerta #${aviso.alertaId} de ${aviso.vecinoNombre} (${aviso.manzana}) → ${aviso.tokens.length} dispositivo(s)`,
            );
        }
        return;
    }

    await enviarLotesFcm(aviso.tokens, {
        notification: {
            title: `SOS · ${aviso.vecinoNombre} · ${aviso.manzana}`,
            body: 'Tocá para ver dónde está y avisar si vas.',
        },
        data: {
            tipo: 'alerta_sos',
            alerta_id: String(aviso.alertaId),
            vecino_nombre: aviso.vecinoNombre,
            manzana: aviso.manzana,
        },
        android: {
            priority: 'high',
            notification: {
                channelId: 'alertas_sos',
                tag: `alerta_${aviso.alertaId}`,
                sound: 'default',
            },
        },
    });
}

/**
 * Envío en segundo plano: un error de FCM nunca debe demorar ni tumbar el POST /alertas.
 */
export function enviarPushSinEsperar(aviso: AvisoPushAlerta): void {
    enviarPushAlerta(aviso).catch((e) => console.error('[push] envío fallido:', e?.message));
}

function resumirTextoChat(texto: string | null, tieneFoto: boolean): string {
    const limpio = texto?.trim();
    if (!limpio) return tieneFoto ? 'Envió una foto' : 'Nuevo mensaje en el chat';
    return limpio.length > 120 ? `${limpio.slice(0, 117)}…` : limpio;
}

/**
 * Envía el push de un nuevo mensaje del chat grupal a los demás vecinos activos.
 * Usa `tag: 'chat_barrio'` para agrupar avisos en la bandeja sin saturar al vecino.
 */
export async function enviarPushChat(aviso: AvisoPushChat): Promise<void> {
    if (aviso.tokens.length === 0) return;

    if (!mensajeria) {
        bandejaPushChat.push(aviso);
        if (process.env.NODE_ENV !== 'test') {
            console.log(
                `[push] (sin Firebase) chat #${aviso.mensajeId} de ${aviso.autorNombre} → ${aviso.tokens.length} dispositivo(s)`,
            );
        }
        return;
    }

    await enviarLotesFcm(aviso.tokens, {
        notification: {
            title: `Chat · ${aviso.autorNombre}`,
            body: resumirTextoChat(aviso.texto, aviso.tieneFoto),
        },
        data: {
            tipo: 'chat_mensaje',
            mensaje_id: String(aviso.mensajeId),
            autor_nombre: aviso.autorNombre,
        },
        android: {
            priority: 'normal',
            notification: {
                channelId: 'chat_barrio',
                tag: 'chat_barrio',
                sound: 'default',
            },
        },
    });
}

/**
 * Envío en segundo plano: un error de FCM nunca debe demorar ni tumbar el POST /mensajes.
 */
export function enviarPushChatSinEsperar(aviso: AvisoPushChat): void {
    enviarPushChat(aviso).catch((e) => console.error('[push] envío chat fallido:', e?.message));
}
