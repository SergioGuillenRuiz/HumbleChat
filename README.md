# Pchat

Chat de texto, voz y vídeo para un grupo de amigos. Sin cuentas, sin contraseñas y sin servidor propio: las aplicaciones se encuentran y se conectan directamente entre sí. Windows y Linux.

## Qué puedes hacer

- **Varias salas a la vez**, cada una con sus amigos y su historial. Canales de texto y de voz, respuestas, reacciones, menciones, mensajes fijados, búsqueda, mensajes directos cifrados y archivos de hasta 64 MB.
- **Sin administradores: se decide votando.** Admitir a quien llega, callar, silenciar o echar lo aprueba la mayoría; quien no está conectado puede tener un representante. Ver [Votaciones](#votaciones-nadie-manda).
- **Voz, cámara y pantalla compartida** con la calidad ajustada sola, enlace por enlace (pantalla en modo Fluida, Óptima o Cine), pulsar para hablar y supresión de ruido. Si tu equipo va justo, baja solo la calidad de lo que envías (nunca la voz).
- **Control remoto de pantalla**: quien ve tu pantalla entera puede pedirte manejarla; solo si aceptas, cada vez. Ver [Control remoto](#control-remoto-de-pantalla).
- **Jugar juntos**: elige la carpeta del servidor de **cualquier juego** y Pchat lo enciende, lo apaga y lo abre a tu sala; tus amigos entran con un clic, sin abrir puertos ni VPN y sin ver tu IP. Mide la latencia entre todos y recomienda quién debería alojar. Ver [Jugar juntos](#jugar-juntos).
- **Escuchar juntos** música de YouTube sincronizada, con cola compartida y sin anuncios.
- **Recuperar tu cuenta con ayuda de amigos** si pierdes el ordenador, sin que tengas que hacer nada antes. Ver [Recuperación](#recuperación-con-amigos).
- **Extras**: superposición de «quién habla» sobre los juegos, ruleta/equipos/dado y pizarra compartida en la llamada, inactividad (silencia a los 30 min, sale a la hora), copia de seguridad de la cuenta, exportar el historial, silenciar salas y canales, bandeja del sistema y actualizaciones automáticas.

## Instalación

Descarga la **última versión** de [Releases](https://github.com/SergioGuillenRuiz/Pchat/releases/latest).

| Sistema | Archivo | Cómo instalarlo |
|---|---|---|
| Windows | `Pchat-Setup-<versión>.exe` | Ábrelo y sigue el instalador. **Se actualiza solo.** |
| Windows (sin instalar) | `Pchat-<versión>-portable.exe` | Ábrelo directamente. No se actualiza solo. |
| Linux (cualquiera) | `Pchat-<versión>-x86_64.AppImage` | Dale permiso de ejecución y ábrelo. **Se actualiza solo.** |
| Arch / CachyOS | `Pchat-<versión>.pacman` | `sudo pacman -U Pchat-<versión>.pacman`. No se actualiza solo. |

En Windows, la primera vez puede salir un aviso de SmartScreen (el programa no está firmado): «Más información» y «Ejecutar de todas formas».

### Primer arranque

1. **Si eres el primero**: «Crear una sala nueva», copia el código y pásalo a tus amigos.
2. **Si te invitan**: pega el código y pulsa «Entrar». Los miembros votan tu admisión; mientras tanto no ves nada de la sala y tu equipo no se conecta con nadie. Al admitirte, conecta solo.
3. Cualquier miembro puede ver el código en el menú de la sala, «Invitar a amigos». Cambia solo cuando se echa a alguien.

### Actualizaciones

**Pchat solo funciona si es la última versión publicada** (así todos hablan el mismo «idioma»): al abrirla comprueba si hay una nueva y, si la hay, no conecta hasta actualizar. El instalador de Windows y el AppImage se actualizan solos; el portable y el `.pacman` muestran el enlace de descarga. Solo consulta la lista pública de versiones: no envía ningún dato tuyo.

## Cómo se usa

- **Salas**: barra de la izquierda; «+» para unirte con un código o crear una. Clic derecho: copiar el código, renombrar (solo tú ves el nombre) o salir.
- **Texto y voz**: `#` para escribir, altavoz para hablar. Abajo a la izquierda están micrófono, auriculares y ajustes; en una llamada, también cámara, pantalla y colgar.
- **Jugar juntos**: menú de la sala → «Jugar juntos» (ver más abajo).
- **Votaciones**: el botón «Votaciones» sobre la lista de miembros (aviso amarillo si algo espera tu voto).
- **Si algo falla**: Ajustes → Diagnóstico muestra el estado de la red y de la llamada; es lo que hay que enseñar para que te ayuden.

## Cómo funciona por dentro

La mayoría de los chats usan un **servidor central** donde pasan y se guardan tus mensajes, tu voz y tu cuenta. Pchat no tiene ningún sitio central: la «sala» son los equipos de los amigos.

<p align="center"><img src="docs/malla.svg" width="100%" alt="Diagrama de una sala de Pchat en tres pasos. Uno: cinco equipos preguntan a un directorio público quién más está en la sala; el directorio solo da direcciones. Dos: cada equipo se conecta directamente, y cifrado, con todos los demás, formando una malla completa. Tres: cada mensaje se reenvía por la malla y cada equipo guarda su copia, de modo que llega aunque dos equipos no puedan conectar entre sí porque un amigo lo reenvía."></p>

- **Encontrarse.** La aplicación pregunta a un directorio público abierto quién más está en la sala (identificada por el **código de sala**, que solo conocéis vosotros) y recibe direcciones. Solo se usa para esto.
- **Todos con todos.** Cada equipo se conecta directamente, y cifrado, con cada miembro. Nadie en medio y nadie «al mando».
- **Tus mensajes viven en tu equipo.** Cada mensaje se envía a todos y se reenvía entre vecinos; al reconectar, dos amigos se pasan lo que les falta. Cada sala tiene su historial aparte.
- **Quién eres.** Una clave secreta que solo existe en tu equipo; cada mensaje lleva tu firma, así que nadie se hace pasar por ti. Tu **ID** es su parte pública.
- **Llamadas.** Voz, cámara y pantalla viajan directas a cada persona de la llamada (pensado para unas 6). Si dos equipos no pueden conectar, se prueba por la conexión del chat y, si tampoco, por un amigo que hace de puente (el único caso en que alguien oye el audio que retransmite).
- **Música.** Por la llamada no viaja audio: cada uno reproduce su copia desde YouTube (en una ventana oculta y aislada) y las aplicaciones se pasan solo el estado (canción, segundo).

<p align="center"><img src="docs/llamadas.svg" width="100%" alt="Los cuatro caminos de una llamada, en orden: directo entre los dos equipos; por la misma conexión que usa el chat; por un amigo que hace de puente y que sí oye el audio; y por un servidor TURN, solo si está configurado. Si un camino no conecta en cuatro segundos se prueba el siguiente."></p>

### Votaciones: nadie manda

Todos tienen el mismo rango. Se votan **admitir**, **callar** (10 min a 7 días), **silenciar** en llamadas, **echar**, **levantar** una sanción, **renovar la llave** y las **reglas de la sala**.

- **Mayoría**: más de la mitad de los miembros sin contar al afectado; caduca a los 7 días.
- **Entrar**: quien llega con el código pide entrar solo y los miembros votan. Hasta ser admitido no se conecta con nadie ni recibe nada de la sala; su petición viaja firmada por un buzón de la red pública.
- **Direcciones (IP)**: en una sala con votaciones solo se habla con miembros, así que quien no lo es (o fue echado) no obtiene ninguna conexión ni, por tanto, ninguna dirección, ni siquiera con una aplicación modificada.
- **Reglas de la sala** (opcionales): todo está permitido hasta que se vota lo contrario. Se pueden prohibir (y volver a permitir) los adjuntos, el envío directo de archivos, compartir puertos, el control remoto de pantalla y escuchar música juntos. Panel «Votaciones» → «Reglas de la sala». Las cumplen las aplicaciones sin modificar.
- **Representante**: solo vota por ti mientras estás desconectado; con tu aplicación abierta votas tú, y tu voto directo siempre gana. Sin cadenas.
- **Echar**: la llave de la sala cambia sola y la reciben los miembros que se quedan; el historial se conserva porque cada mensaje va firmado por su autor.
- **Límites**: callar y no enseñar nada a quien no es miembro lo cumplen las aplicaciones de los miembros; una aplicación modificada podría saltárselo. Quien lleva más de 30 días fuera necesita el código nuevo.

### Control remoto de pantalla

Dejar que otra persona maneje tu ordenador es lo más delicado que hace la aplicación, así que **no puede ocurrir sin que lo decidas ni seguir cuando ya no quieras**:

- **Decides tú, cada vez**, en un diálogo del propio sistema (la interfaz no puede contestarlo): «Rechazar» es lo predeterminado, a los 30 s se rechaza solo y el permiso nunca se recuerda. Con límites de peticiones y la opción de bloquear a esa persona.
- **Solo quien pidió**, por la conexión directa con él (nunca por un tercero), con una pantalla **entera** y mientras estéis los dos en la llamada.
- **Siempre se ve y se puede parar**: aviso rojo con «Detener» y atajo `Ctrl+Alt+Mayús+Esc`. Se corta solo si el controlador calla 4 s, a los 30 min, al dejar de compartir, colgar o caerse la conexión, y suelta todas las teclas y botones.
- **Solo lo necesario**: ratón y teclas normales (sin tecla de Windows, multimedia ni energía). El portapapeles de texto es opcional (apagado por defecto) y avisa cada vez.
- **Dónde**: Windows, Linux con X11 y Linux con Wayland (por el portal del escritorio, que enseña además su propio permiso; solo con un monitor). En Windows no llega a ventanas de administrador ni a la pantalla de permisos (UAC), y las dos personas lo ven claro. Quien controla puede hacer lo mismo que tú: acepta solo a quien conoces.

### Recuperación con amigos

Tu cuenta (identidad y llaves de sala, sin historial) se cifra con una clave aleatoria que se reparte con el esquema de **Shamir** entre 2 y 7 amigos, de los que bastan `t` (mínimo 2): con menos partes no se sabe nada de la clave. Cada amigo guarda su parte y la copia cifrada, nunca la clave.

- **Automático**: cuando hay 2 o más amigos conectados un rato, Pchat reparte la clave (hasta 5) y la repara si alguien se va. El reparto anterior no se retira hasta que el nuevo está completo. Elegir a mano está en «Avanzado».
- **Los amigos guardan su parte «a ciegas»** (sin avisos): así no pueden organizarse entre ellos ni sentirse presionados. Para ayudar, cada uno elige **a quién** ayuda desde el menú de la sala.
- **Entregar una parte es siempre una decisión consciente** (diálogo del sistema con «Cancelar» por defecto) y **la sala recibe un aviso antes**, así que la dueña verdadera, si aún tiene su equipo, puede retirar el reparto al instante.
- **Equipo nuevo**: crea un código de un solo uso; los amigos se conectan directamente con él, cada uno cuando pueda (las partes se guardan 7 días), y antes de aplicar la cuenta Pchat pregunta «¿es tu cuenta?».
- **Límites**: los `t` amigos juntos pueden abrir tu cuenta (es lo que significa «t de n»; elige a personas que no se confabulen), quien convenza a `t` de que es otra persona se queda con ella (por eso la sala se entera de cada entrega), y quien ayuda ve la IP del equipo nuevo.

### Jugar juntos

**Servidor propio, para cualquier juego.** «Jugar juntos» → «Crear mi servidor»: eliges el juego y o bien **Pchat instala el servidor de Minecraft por ti** (descarga el oficial de Mojang, y Java si te falta, y lo comprueba), o bien **traes tú la carpeta** del servidor (Minecraft, Terraria, Valheim, Factorio, Palworld, Rust, Project Zomboid…): Pchat reconoce el juego y propone con qué arrancarlo. En Minecraft, Terraria y Factorio además tienes el panel completo (quién está dentro, expulsar o vetar, opciones del juego y copias de seguridad); en el resto, consola, archivos y copias. Puedes **programar el encendido** (días y hora; opcionalmente cuánto dura) para que esté listo cuando jugáis: solo funciona con Pchat abierto. **Alojamiento por turnos** (Minecraft, Terraria y Factorio): el mundo viaja entre los amigos que lo aceptan y lo enciende quien esté conectado, así que se puede jugar aunque el dueño no esté; cada amigo tiene que aceptarlo antes en su equipo y quien lo aloja puede ver y cambiar el mundo, así que es para gente de confianza. Si no lo reconoce, tú le dices el juego y el puerto. Para un `.jar` hace falta Java (el camino automático lo trae).

- Lo enciende **sin shell propio y en tu carpeta**, vigila cuándo está listo, lo apaga con la orden del juego para que guarde el mundo (y cierra todo lo que arrancó) y **«Quitar» nunca borra tus archivos ni tu mundo**.
- **Minecraft** es el único con ayuda extra: escribe el `eula.txt` solo si lo aceptas, fija `server.properties` en cada arranque para que solo escuche en tu equipo y permite, si lo marcas, **cuentas no premium** (Battly, TLauncher…).
- Los argumentos extra que añadas se confirman en una ventana de Pchat con la orden completa antes de arrancar.
- **Panel de administración** (pestañas en el propio cuadro de «Jugar juntos»): estado y dirección, **consola** en vivo con atajos, **jugadores** (quién está dentro, lista blanca, operadores, expulsar y vetar), **acceso** (qué personas de tu sala pueden entrar), **mundos y archivos** (tamaño y explorador de solo lectura), **copias de seguridad** (también con el servidor encendido; restaurar pide confirmación y guarda antes una copia para poder deshacerlo), **opciones** del juego y **políticas** (apagar si no hay nadie, volver a encenderlo si se cae, copias automáticas).

**Abrirlo a la sala** pide **una confirmación por servidor** en una ventana de Pchat («Ahora no» es lo predeterminado). Tus amigos reciben «Ana comparte «Nuestro mundo»» con **«Unirme»**: se les copia la dirección (`127.0.0.1:puerto`) y se les dice cómo conectarse en el juego. Si ya tenías un servidor funcionando por tu cuenta, Pchat lo reconoce y te ofrece compartirlo con un clic.

**Compartir un puerto** (lo que hay debajo): solo lo que decides, con quien decides y mientras quieras.

- **Confirmas tú, cada vez**, en una ventana del propio Pchat que la interfaz no puede contestar; los puertos delicados (SSH, escritorio remoto, bases de datos…) exigen además una casilla de riesgo. No se recuerda: al cerrar Pchat se corta todo.
- **Solo ese puerto y solo tu equipo** (`127.0.0.1`), y **solo miembros**: se comprueba en cada conexión; quien deja de serlo (por una votación) pierde lo que tuviera abierto.
- **Nadie ve tu IP**: todo va cifrado por la conexión directa entre miembros, con límites y control de flujo para que nadie te agote el equipo.
- **Quien recibe también decide**: «Usar» abre un puerto solo en su equipo. Para el servidor, todos los jugadores llegan como `127.0.0.1`: los bloqueos por IP afectarían a todos a la vez.
- **Quién aloja**: cada equipo mide su latencia con cada amigo y se recomienda al que mejor queda (solo es una recomendación).
- Sirven los juegos que dejan **conectar escribiendo una dirección**, no los que solo se unen desde Steam, Xbox o Epic. No se ha probado con juegos reales aparte de Minecraft.

### En qué se diferencia de un chat con servidor

| | Chat con servidor | Pchat |
|---|---|---|
| **Tus mensajes** | En los servidores de una empresa | En los equipos de los miembros |
| **Cuenta** | Correo, contraseña y datos | Ninguna: la identidad se crea sola en tu equipo |
| **Si el servicio cierra** | Se pierde todo | No hay nada que cerrar |
| **Desconectado** | El servidor guarda lo que te pierdes | Lo recibes al coincidir con un amigo que lo tenga |
| **Tamaño** | Miles de personas | Grupos de amigos (unas 6 por llamada) |
| **Moderación** | Roles y administradores | Todo se vota entre los miembros |

Lo que se cede a cambio de no depender de nadie:

- Si nadie de la sala está conectado, no recibes lo que se escribió mientras tanto.
- Quien es echado se queda con lo que ya recibió; los mensajes directos ocultan su contenido, su longitud y a quién van, no que los escribes ni cuándo.
- El historial, los archivos y las llaves se guardan **cifrados** en el disco (AES-256) con una clave del llavero del sistema: protege frente a copiar el disco, no frente a un programa malicioso con tu mismo usuario.
- **Copia de seguridad de la cuenta**: Ajustes → Mi cuenta → «Guardar una copia…» crea un `.humblebackup` cifrado con una frase. Sin copia, al cambiar de equipo serías otra persona para tus amigos (o usa la recuperación con amigos).
- El audio del sistema al compartir pantalla solo existe en Windows; en Wayland la tecla global de pulsar para hablar puede no funcionar.

## Servicios externos

| Servicio | Para qué |
|---|---|
| Nodos de arranque de Hyperswarm | Que las aplicaciones se encuentren |
| Servidores STUN de Google, Cloudflare y Twilio | Averiguar la dirección pública para las llamadas |
| GitHub | Avisar de versiones nuevas y descargarlas |
| Las páginas que enlazas | Solo quien envía el enlace visita la página, una vez, para la vista previa |
| YouTube (solo con «Escuchar juntos») | Título, búsqueda y reproducción en una ventana oculta que no ve la sala ni la llamada |

Para no depender de los públicos, `node scripts/own-node.js --host <IP pública>` genera un `network.json` (admite también un servidor TURN) que se coloca en la carpeta de datos de la aplicación.

## Desarrollo

Solo para quien quiera ejecutar o modificar el código. Requisitos: Node.js 22 y Git.

```bash
git clone https://github.com/SergioGuillenRuiz/Pchat.git
cd Pchat
npm install
npm start            # ejecutar sin compilar
npm run verify       # todas las pruebas (con Electron real)
npm run dist:public  # instaladores sin llave de sala, para publicar
```

`npm run dist:all` incluye la llave de la sala (`group.key`): es para uso privado, no lo publiques. Las versiones se publican con el flujo «Nueva versión» de GitHub Actions.
