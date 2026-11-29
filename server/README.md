# Server de conexión de Pasalo

Server de señalización para conectar equipos de redes distintas. Solo presenta a los equipos: muestra quién está conectado y lleva las solicitudes de conexión. Cuando alguien acepta una, cada lado recibe el código de iroh del otro, los dos se van del server y desde ese momento hablan directamente por iroh. Por el server no pasan archivos, mensajes ni llamadas.

Es una sola función para Vercel (`api/[action].js`) con MongoDB (pensado para MongoDB Atlas).

## Desplegar en Vercel

1. En MongoDB Atlas, crea un clúster (el gratuito M0 basta) y un usuario de base de datos. En **Network Access**, permite `0.0.0.0/0`: las funciones de Vercel no tienen IP fija.
2. En Vercel, **Add New → Project**, importa este repositorio y pon **Root Directory** en `server`. No hace falta tocar el framework ni los comandos de build.
3. En **Settings → Environment Variables**, añade:

   | Variable | Valor |
   |---|---|
   | `MONGODB_URI` | La cadena de conexión de Atlas (`mongodb+srv://usuario:contraseña@…`) |
   | `MONGODB_DB` | Opcional. Nombre de la base de datos (por defecto `pasalo`) |

4. Despliega y comprueba `https://<tu-proyecto>.vercel.app/api/v1/health`. Tiene que contestar `{"ok":true}`.
5. La app viene apuntando a `https://pasalo-server.vercel.app` (`DEFAULT_SERVER` en `app/src-tauri/src/lib.rs`). Para usar otro despliegue, cámbialo ahí antes de compilar o ponlo en ⚙ **Ajustes → Server de conexión**.

Los índices (incluidos los TTL que borran lo abandonado) se crean solos la primera vez.

## Cómo funciona

La API va por versiones. Las apps actuales usan `/api/v1/<acción>`; las rutas sin versión (`/api/<acción>`) son las de las apps anteriores y no cambian, para poder retirarlas cuando ya nadie las use. Cada cambio que no sea compatible va en una versión nueva (`v2`, `v3`…).

Todo es `POST /api/v1/<acción>` con un JSON que lleva `id` (el identificador del equipo) y `token` (aleatorio, de cada sesión):

| Acción | Qué hace |
|---|---|
| `join` | Entra con `name`, `platform` y `code` (el código de iroh, que solo se revela al aceptar). |
| `sync` | Espera hasta 20 s a que cambie algo y devuelve la lista de conectados, las solicitudes recibidas y las respuestas a las propias. Si no cambió nada, solo devuelve la versión `v`. |
| `users` | (Solo v1) Una página de los conectados (para Descubrir): `q` busca en el nombre, `platforms` (opcional, una lista como `["android", "ps4"]`) deja solo esos tipos de equipo, `offset` y `limit` (hasta 50) eligen la página. Devuelve `users`, `total` y `offset`. |
| `request` | Pide conectarse con `to`. |
| `cancel` | Retira una solicitud propia. |
| `answer` | Acepta (`accept: true`) o rechaza una solicitud recibida. Al aceptar devuelve la pareja con su código y saca a los dos del server: las demás solicitudes de los dos se cancelan y ya no aparecen para nadie. |
| `leave` | Sale del server. |

Gasto en el móvil: mientras se está conectado y sin hacer nada, una petición pequeña cada 20 s. Sin pulsar **Descubrir**, la app no habla con el server (salvo por las listas de misiones compartidas, si las hay; ver abajo).

Un equipo que deja de sincronizar desaparece de la lista a los 45 s. Las solicitudes sin contestar caducan a los 5 minutos.

## Listas de misiones compartidas

Las misiones (mandados en un mapa) se guardan en cada equipo. Cuando una lista se comparte con alguien, el server guarda sus misiones **abiertas** para que todos los miembros las reciban, y solo eso:

- Todo llega cifrado desde los equipos con la clave de la lista (AES-256-GCM), que viaja de un equipo a otro por el chat y nunca pasa por aquí. El server solo ve identificadores, números de versión y si una misión está abierta, hecha o eliminada.
- Una misión completada (o eliminada) se borra en cuanto todos los miembros confirman que la tienen, o a los 30 días. Desde entonces solo vive en los equipos.

Es una sola acción, solo en v1: `POST /api/v1/missions` con

| Campo | Qué es |
|---|---|
| `board` | Id de la lista (32 hex). La primera petición la crea. |
| `auth` | Lo que el server comprueba (64 hex, derivado de la clave; no sirve para leer nada). Lo fija quien crea la lista. |
| `member` | `{ id, blob }`: el miembro que llama y su nombre cifrado. |
| `v` | Opcional. La versión de la lista que el equipo ya tiene: si sigue siendo la actual, la respuesta es solo `{ v }`. |
| `changes` | Opcional. `[{ id, v, blob, state }]` con `state` `open`, `done` o `gone`. Se queda el cambio con el `v` más alto. |
| `seen` | Opcional. Ids de misiones cerradas que este equipo ya tiene. |
| `meta` | Opcional. `{ v, blob }`: nombre y recompensas de la lista, cifrados. |
| `leave` | Opcional. El miembro sale; cuando sale el último, la lista se borra. |

Contesta `{ v, meta, members, missions }`. Límites: 20 miembros y 300 misiones abiertas por lista, 60 cambios por petición y 10 listas nuevas por IP y minuto. Una lista que nadie sincroniza en 180 días se borra sola.

Colecciones: `mission_boards` y `mission_items` (ver `lib/missions.js`).

## Probar en local

```sh
npm install
npm test            # pruebas contra un MongoDB real en memoria
npm run dev         # server en http://localhost:3000 (MongoDB en memoria si no hay MONGODB_URI)
```

Para probar con un móvil por USB: `adb reverse tcp:3000 tcp:3000` y en Ajustes `http://localhost:3000`. El CLI también puede entrar: `pasalo listen --server http://localhost:3000` (añade `--connect <nombre>` para pedir conexión con alguien, o `--yes` para aceptar todo).
