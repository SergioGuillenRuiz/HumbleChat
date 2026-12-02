# Pchat

Chat de texto, voz y vídeo para un grupo de amigos. Sin cuentas, sin contraseñas y sin servidor propio: las aplicaciones se encuentran y se conectan directamente entre sí. Windows y Linux.

## Qué puedes hacer

- **Varias salas a la vez**, cada una con sus amigos y su propio historial. Pasas de una a otra desde la barra de la izquierda y en las que no miras te llegan los avisos de mensajes sin leer.
- **Sin administradores: se decide votando.** Todos tienen el mismo rango. Admitir a quien llega, callar, silenciar o echar a alguien lo aprueba la mayoría de los miembros, y quien no está conectado puede tener un representante que vote por él. Ver [Votaciones](#votaciones-nadie-manda).
- **Canales de texto y de voz** que se crean, renombran y borran. Formato (negrita, cursiva, código), respuestas, ediciones, reacciones, menciones, mensajes fijados, búsqueda y vistas previas de enlaces.
- **Mensajes directos cifrados**, archivos de hasta 64 MB y avatares.
- **Voz, cámara y pantalla compartida** en buena calidad, con supresión de ruido, umbral de sensibilidad y pulsar para hablar con tecla global. **La calidad se ajusta sola, enlace por enlace**: si la conexión de una persona va mal se le manda algo menos de calidad para que no se corte, y a quien tiene una conexión excelente se le manda más (la voz va de 16 a 128 kbps). La pantalla tiene tres modos: **Fluida** (1080p a 60 fps, para juegos), **Óptima** (la mejor imagen que aguanten tu equipo y tu red, sin tirones, hasta 1440p a 60 fps; si baja por un mal momento, vuelve a subir en cuestión de segundos) y **Cine** (la calidad de una plataforma de streaming: 1080p a unos 5 Mbps con audio estéreo de 128 kbps, nunca por debajo de 24 imágenes por segundo, y quien lo ve usa un amortiguador mayor para que no haya tirones). Los tres modos suben y bajan de resolución solos según la CPU de quien comparte y la red de cada espectador. Además, **la aplicación mira lo holgado que va tu ordenador** (procesador, memoria y fluidez de la propia interfaz): si va justo, baja sola la calidad de la pantalla y la cámara que envías y quita animaciones; cuando vuelve a ir holgado, la sube. Nunca pasa de lo que tú elegiste, nunca toca la voz y no tienes que hacer nada. Se apaga en Ajustes → Aplicación.
- **Control remoto de pantalla**: quien ve la pantalla entera de otra persona puede pedirle que le deje manejarla (para ayudarla, enseñarle algo o jugar juntos). Solo ocurre si ella acepta en un aviso del sistema, **cada vez**, y mientras dure se ve un aviso rojo y se corta al instante con `Ctrl+Alt+Mayús+Esc`. Ver [Control remoto](#control-remoto-de-pantalla).
- **Música juntos**: busca una canción por nombre o pega el enlace de un vídeo o de una lista de YouTube y suena a la vez para todos los que quieran escuchar, con cola compartida, pausa, avance y volumen propio. Sin anuncios y también con los vídeos que YouTube no deja incrustar en otras páginas.
- **Jugar juntos: compartir un puerto.** Si tienes un servidor de juego (Minecraft, Valheim, Terraria, Factorio…) o cualquier servicio funcionando en tu ordenador, se lo ofreces a quien tú elijas de la sala y se conecta como si estuvieras en la misma red: **sin abrir puertos en el router, sin VPN y sin que nadie vea tu dirección IP**. Además, la aplicación **mide la latencia entre todos** por esa misma conexión y te dice **quién debería alojar** para que todos jueguen con el mejor ping. Ver [Compartir un puerto](#compartir-un-puerto).
- **Superposición de «quién habla»**: una lista pequeña en una esquina de la pantalla, **encima del juego o del programa que uses**, con quién habla (con su foto). No recibe clics ni toma el teclado, y solo se ve cuando estás en una llamada y Pchat no está delante. Se enciende con un botón en la llamada o en Ajustes → Voz y vídeo, donde eliges esquina, tamaño y si enseña solo a quien habla o a todos. Funciona en Windows y en Linux con X11; en Wayland el sistema no deja dibujar encima de otras ventanas. En un juego a pantalla completa «exclusiva» puede no verse (usa la ventana sin bordes).
- **Utilidades en la llamada**: ruleta con los miembros de la llamada, equipos aleatorios, cara o cruz, dado, orden aleatorio y una **pizarra compartida** donde dibujan todos a la vez. El resultado es el mismo para todos.
- **Inactividad**: en una llamada, a los 30 minutos sin tocar nada se silencia tu micrófono y a la hora se sale de la llamada (se puede desactivar en Ajustes).
- **Comodidades de escritorio**: bandeja del sistema, inicio automático, aviso de mensajes sin leer y actualizaciones automáticas.

## Instalación

Descarga el archivo de la **última versión** en la página de [Releases](https://github.com/SergioGuillenRuiz/HumbleChat/releases/latest).

| Sistema | Archivo | Cómo instalarlo |
|---|---|---|
| Windows | `Pchat-Setup-<versión>.exe` | Ábrelo y sigue el instalador. **Se actualiza solo.** |
| Windows (sin instalar) | `Pchat-<versión>-portable.exe` | Ábrelo directamente. No se actualiza solo: hay que descargar la versión nueva. |
| Linux (cualquier distribución) | `Pchat-<versión>-x86_64.AppImage` | Dale permiso de ejecución (clic derecho, Propiedades, Permisos) y ábrelo con doble clic. **Se actualiza solo.** |
| Arch / CachyOS | `Pchat-<versión>.pacman` | `sudo pacman -U Pchat-<versión>.pacman`. Aparece en el menú de aplicaciones. No se actualiza solo. |

En Windows, la primera vez puede salir un aviso de SmartScreen porque el programa no está firmado: pulsa «Más información» y «Ejecutar de todas formas».

### Primer arranque

1. **Si eres el primero del grupo**: elige «Crear una sala nueva», copia el código que aparece y pásaselo a tus amigos. Las votaciones se activan solas.
2. **Si te invitan**: pega el código de sala que te han pasado y pulsa «Entrar». Solo hace falta la primera vez. Pides entrar sin hacer nada más: los miembros votan tu admisión y, hasta entonces, no ves ni escribes nada de la sala (solo una pantalla de espera) y tu equipo no se conecta con nadie. Cuando te admiten, conecta solo en unos segundos.
3. Cualquier miembro puede volver a ver el código en el menú de la sala, «Invitar a amigos», que también te da el enlace de descarga para pasárselo a otros. El código cambia solo cuando se echa a alguien.

### Actualizaciones

Para que todos hablen el mismo «idioma», **Pchat solo funciona si es la última versión publicada**. Al abrirla comprueba si hay una nueva y, si la hay, no se conecta hasta actualizar. Con el instalador de Windows y el AppImage se descarga e instala sola y se reinicia; no tienes que hacer nada. Si la tienes abierta, avisa con 30 segundos de antelación. Con el portable y el `.pacman` te muestra el enlace de descarga.

Para saberlo solo consulta la lista pública de versiones del proyecto; no envía ningún dato tuyo.

## Cómo se usa

- **Salas**: la barra de la izquierda tiene una por sala. Pulsa el «+» para unirte con un código o crear una nueva. Con el botón derecho sobre una sala puedes copiar su código, renombrarla (el nombre solo lo ves tú) o salir de ella, con la opción de borrar su historial de tu equipo.
- **Texto y voz**: elige un canal con `#` para escribir o uno con altavoz para hablar. Abajo a la izquierda están el micrófono, los auriculares y los ajustes; durante una llamada, también la cámara, la pantalla y colgar. Si cambias de sala estando en una llamada, te pregunta antes, porque saldrás de ella.
- **Música**: en una llamada, el botón de la nota (junto a compartir pantalla) abre «Escuchar juntos». Escribe el nombre de una canción (salen resultados para elegir) o pega el enlace de un vídeo o de una lista de reproducción, y se añade a la cola; cualquiera de la llamada puede añadir, pausar, saltar o quitar canciones. A quien llega se le avisa de que hay música, pero solo la oye si pulsa «Escuchar juntos». Ensordecerte la silencia.
- **Control remoto**: mientras ves la pantalla compartida de alguien, si la comparte entera (no una ventana), aparece «Pedir control» en la barra de arriba del vídeo. La otra persona recibe un aviso del sistema con tu nombre y tendrá que pulsar «Permitir esta vez». Si lo acepta, tu ratón y tu teclado sobre ese vídeo manejan su pantalla, y para soltarlo pulsas `Ctrl+Alt+Mayús+Esc` o «Soltar control». El teclado se envía por posición de tecla, así que depende de la distribución del equipo de ella.
- **Jugar juntos**: menú de la sala (arriba a la izquierda) → «Jugar juntos». Arriba ves **quién debería alojar** (marca quiénes van a jugar y se recalcula al momento). Para compartir tu servidor: pon el puerto y con quién (toda la sala o personas concretas) y pulsa «Compartir…»; el sistema te pedirá confirmación. Tus amigos ven la oferta, pulsan «Usar» y en su juego se conectan a `127.0.0.1` y al puerto que les indica. Mientras compartes, una franja en la barra lateral te lo recuerda y recibes un aviso cada vez que alguien se conecta; «Dejar de compartir» lo corta al instante.
- **Utilidades**: el botón del dado (o la llave en la cabecera del canal de voz) abre ruleta, equipos, cara o cruz, dado y orden aleatorio. La ruleta y los equipos traen ya a las personas de la llamada; puedes quitar a alguien o añadir opciones.
- **Pizarra**: en las mismas utilidades. Se abre sola a todos los de la llamada cuando alguien dibuja (si la cierras, no se te vuelve a abrir). Hay 8 colores y 3 grosores; «Deshacer» quita solo tu último trazo, «Borrar todo» (dos clics) la vacía para todos, y «Guardar» la baja como imagen. Quien entra más tarde a la llamada ve lo que ya estaba dibujado. Cualquiera de la llamada puede dibujar y borrar. Se queda en memoria mientras dure la llamada: al salir se olvida.
- **Verificar identidad**: las conexiones y los mensajes van atados a la clave de cada persona, así que nadie puede suplantar una identidad que ya existe; lo que no puede saber nadie es que esa clave sea la persona que tú crees (el nombre lo elige cada uno). En la ficha de cada miembro, «Verificar identidad» muestra un código de 30 cifras que calculan los dos equipos: si coincide cuando lo comparas por otro medio (en persona, por teléfono), esa clave es suya y queda marcada con ✓ (solo para ti). Es opcional y secundario: lo que más protege del parecido entre personas es la regla de nombres de abajo.
- **Nombres que no se confunden**: no se puede usar un nombre igual o casi igual al de otro miembro (sin importar mayúsculas, tildes, espacios ni letras que se parecen, como 0/o, 1/l o una «а» cirílica). Tu aplicación lo rechaza al cambiarte el nombre, la votación de entrada avisa si quien llega se parece a alguien, y quien entra con un nombre parecido tiene que elegir otro. Si aun así coincidieran (una aplicación modificada o dos personas a la vez), a ambos se les añade `#` y 4 letras de su identidad, así que nunca se ven dos iguales.
- **Exportar el historial**: Ajustes → Almacenamiento guarda en una carpeta la sala activa y tus mensajes directos como `index.html` (se abre en cualquier navegador, sin scripts) e `historial.json`, con los archivos y fotos que tengas guardados si quieres. Sirve para llevártelo; no cambia nada de la sala.
- **Silenciar**: con el botón derecho sobre una sala, un canal o un mensaje directo eliges qué te avisa: todo, solo menciones o nada. Un canal puede tener su propio nivel (incluso «todo» dentro de una sala silenciada) y lo silenciado se ve atenuado y no suma números ni suena. Es solo cosa tuya: no lo ve nadie. En Ajustes → Notificaciones están las dos opciones generales (avisos de escritorio y sonidos) y la lista de lo silenciado.
- **Votaciones**: el botón «Votaciones» sobre la lista de miembros (con un aviso amarillo cuando algo espera tu voto) abre quién quiere entrar, las votaciones abiertas, las recientes y tu representante. Para proponer algo contra alguien, pulsa su nombre y «Proponer una sanción…». Al volver tras una ausencia, un resumen te cuenta lo que se decidió.
- **En privado**: pulsa el nombre de un amigo y «Enviar mensaje».
- **Si algo falla**: Ajustes, Diagnóstico muestra el estado de la red y de la llamada, y cómo se está conectando cada amigo. Es lo que hay que enseñar para que te ayuden.

## Cómo funciona por dentro

La mayoría de los chats funcionan con un **servidor central**: tus mensajes, tu voz y tu cuenta pasan por los ordenadores de una empresa, que es quien los guarda. Pchat funciona al revés: **no hay ningún sitio central**, la «sala» son los propios equipos de los amigos.

<p align="center"><img src="docs/malla.svg" width="100%" alt="Diagrama de una sala de Pchat en tres pasos. Uno: cinco equipos preguntan a un directorio público quién más está en la sala; el directorio solo da direcciones. Dos: cada equipo se conecta directamente, y cifrado, con todos los demás, formando una malla completa. Tres: cada mensaje se reenvía por la malla y cada equipo guarda su copia, de modo que llega aunque dos equipos no puedan conectar entre sí porque un amigo lo reenvía."></p>

- **Encontrarse.** Cuando abres la aplicación, pregunta a un directorio público abierto «¿quién más está en esta sala?» y recibe las direcciones de tus amigos. El directorio no guarda conversaciones: es como una guía telefónica, y solo se usa para este primer paso. La sala se identifica con el **código de sala**, que solo conocéis vosotros.
- **Todos con todos (una malla).** A partir de ahí tu equipo se conecta directamente con **cada uno** de los demás que estén en la sala (todos con todos), con una conexión cifrada y solo con quien conozca el código. No hay nadie en medio ni nadie «al mando»: si falta un equipo, el resto sigue como si nada.
- **Tus mensajes viven en tu equipo.** Cada persona guarda en su ordenador el historial de las salas en las que está. Cada mensaje nuevo se envía a todos y cada equipo lo reenvía a sus vecinos, así que llega incluso a quien no puede conectar directamente con quien lo escribió. Cuando dos amigos se conectan, comparan lo que tienen y se pasan lo que le falta a cada uno. Por eso no hace falta que todos estén conectados a la vez, pero sí que alguien que tenga un mensaje coincida con quien le falta.
- **Quién eres.** Al instalar, la aplicación crea una identidad: una clave secreta que solo existe en tu equipo (no hay cuentas ni contraseñas). Cada mensaje que escribes lleva tu firma, así nadie puede hacerse pasar por ti ni cambiar lo que dijiste. Tu **ID** es la parte pública de esa clave; es la misma en todas tus salas.
- **Cada sala, su mundo.** Cada sala tiene su propia conexión, sus amigos y su historial guardado aparte: lo de una sala nunca se mezcla ni se envía a otra, aunque estés en las dos a la vez.
- **Llamadas.** La voz, la cámara y la pantalla viajan directamente de tu equipo al de cada persona de la llamada, sin pasar por ningún sitio, como una llamada sin central. Como cada uno envía su imagen y su voz a cada uno de los demás, el esfuerzo crece con la gente: por eso está pensado para unas 6 personas por llamada. Algunas redes (los datos del móvil o los routers muy estrictos) no dejan que dos equipos se conecten así; en ese caso la aplicación hace pasar la llamada por la misma conexión que ya usa el chat, y si tampoco es posible, otro amigo con mejor conexión hace de puente. Todo va cifrado por el camino; solo en este último caso, el amigo que hace de puente oye el audio que retransmite.
- **Música.** Por la llamada no viaja audio de música: cada persona que decide escuchar reproduce su propia copia desde YouTube, y las aplicaciones se pasan entre sí un estado muy pequeño (qué canción, si suena, en qué segundo) para ir a la vez. YouTube se abre en una ventana aparte y oculta, sin acceso a nada de tu chat, y se le quitan los anuncios para que todos se mantengan a la vez.
- **Actualizaciones.** Cada versión nueva es obligatoria para que todos se entiendan; la aplicación la descarga sola de la página de versiones del proyecto.

<p align="center"><img src="docs/llamadas.svg" width="100%" alt="Los cuatro caminos de una llamada, en orden: directo entre los dos equipos; por la misma conexión que usa el chat; por un amigo que hace de puente y que sí oye el audio; y por un servidor TURN, solo si está configurado. Si un camino no conecta en cuatro segundos se prueba el siguiente."></p>

### Votaciones: nadie manda

Todos los miembros tienen el mismo rango y nadie puede admitir, callar, silenciar o echar a nadie por su cuenta. Se votan seis cosas: **admitir** a quien llega, **callar** (no puede escribir; 10 min, 1 h, 24 h, 7 días o hasta que se levante), **silenciar** (no puede hablar en las llamadas), **echar**, **levantar** una sanción y **renovar la llave** de la sala.

- **Mayoría.** Gana si vota a favor más de la mitad de los miembros, sin contar a la persona afectada. Quien propone cuenta como un «sí» (quien pide entrar, no). La decisión vale en cuanto se alcanza esa mayoría; si en 7 días no se alcanza, caduca. Cada persona puede tener tres votaciones abiertas a la vez.
- **Entrar.** Quien llega con el código de la sala pide entrar solo y los miembros lo votan. Mientras tanto **no se conecta con nadie** y no recibe nada de la sala (ni mensajes, ni canales, ni quién hay, ni cómo se llaman, ni si hay una llamada): solo ve una pantalla de espera, y nada de lo que intente escribir se acepta. Su petición viaja firmada por un buzón de la red pública (no por una conexión), y los miembros la leen cuando alguien llama a su puerta. Los miembros solo saben su nombre. Al ser admitido su equipo conecta solo con los miembros, recibe el historial y entra.
- **Direcciones (IP).** Una conexión directa enseña la dirección de cada lado, así que en una sala con votaciones **solo se habla con miembros**: tu equipo no contesta ni llama a nadie que no lo sea. Quien tiene el código pero no ha sido admitido (o fue echado) no obtiene ninguna conexión y por tanto ninguna dirección, ni siquiera con una aplicación modificada: la protección está en los equipos de los miembros, no en la de quien llega. Los miembros sí ven la dirección de los demás miembros. Lo que no se puede evitar, en ninguna aplicación de este tipo, es que los nodos de la red pública por los que pasa la búsqueda vean tu dirección, aunque no saben de qué sala es (solo ven una huella del código).
- **Representante.** Eliges a otro miembro y, **solo mientras no estés conectado** (tras un minuto sin conexión, para que un corte breve no cuente), su voto cuenta también por ti. Con tu aplicación abierta esa opción no existe: votas tú. Si vuelves y la votación sigue abierta, tu voto directo manda; si ya se cerró, es firme. No hay cadenas: tu representante no puede pasar tu voto a otro. Lo cambias o quitas cuando quieras y, al volver, «Mientras no estabas» te cuenta qué se decidió y cómo contó tu voto.
- **Echar y renovar la llave.** Al aprobarse, la llave de la sala cambia sola: cada miembro que se queda recibe la nueva, sellada para él, y quien no esté conectado la recibe al volver (la antigua se sigue aceptando 30 días solo para eso). El historial no se pierde, porque cada mensaje va firmado por su autor, no por la llave. Quien fue echado no puede volver, aunque conserve la llave.
- **Límites.** Callar, no enseñar nada a quien aún no es miembro y que el representante solo vote por los ausentes lo cumplen las aplicaciones de los miembros: no se puede demostrar a distancia que alguien está desconectado, así que una aplicación modificada podría saltárselo (el resto no vería los mensajes de un callado). Quien llega nuevo se fía de la primera lista de miembros que recibe. Quien pasa más de 30 días fuera, más de cuatro cambios de llave, o esperaba entrar cuando se cambió la llave, necesita el código nuevo.

### Control remoto de pantalla

Dejar que otra persona maneje tu ordenador es lo más delicado que hace la aplicación, así que está pensado para que **no pueda pasar sin que tú lo decidas ni seguir pasando cuando ya no quieras**:

- **Tú decides, cada vez.** Aparece un diálogo del propio sistema operativo (no de la aplicación: la interfaz no puede contestarlo ni falsearlo) con el nombre y un código de quien pide. «Rechazar» es la opción por defecto, a los 30 segundos se rechaza solo y el permiso nunca se recuerda: la siguiente vez vuelve a preguntar. También puedes «Rechazar y bloquear a esta persona» hasta cerrar la aplicación. Si hay otra persona en la sala con un nombre igual o casi igual, el diálogo te lo advierte. Un diálogo a la vez, 3 peticiones por persona y minuto y 8 en total cada 10 minutos.
- **Solo quien pidió, solo por esa conexión.** Se reconoce por la clave de la conexión directa con él (la misma que protege los mensajes), nunca por lo que diga un mensaje; además cada sesión lleva un identificador secreto que solo conocéis los dos. Otro miembro, otra sala o una sesión anterior no sirven. Nunca viaja por un tercero (el relé que ayuda a los NAT estrictos): sin conexión directa, no hay control.
- **Solo una pantalla entera, y solo en la llamada.** No se puede ceder una ventana suelta, y los dos tenéis que seguir en la misma llamada.
- **Siempre se ve y siempre se puede parar.** No empieza si no se puede poner el aviso rojo (arriba, en el centro de la pantalla compartida, con el botón «Detener») ni registrar el atajo de emergencia `Ctrl+Alt+Mayús+Esc`. El ratón del controlador nunca entra en la zona del aviso, así que no puede pulsarlo ni taparlo.
- **Se corta solo** si el controlador calla 4 segundos, si pasan 30 minutos (para seguir hay que volver a pedir y volver a aceptar), si dejas de compartir, si colgáis, si se cierra el aviso, si cambia la pantalla, si se cae la conexión o si cierras la aplicación. Al cortar se sueltan todas las teclas y botones que estuvieran pulsados.
- **Copiar y pegar texto, solo si lo quieres.** Desactivado por defecto (Ajustes → Aplicación). Si lo activas, el diálogo de cada sesión trae una casilla marcada que puedes desmarcar: con ella, quien controla puede enviarte texto a tu portapapeles y pedirte el tuyo (solo texto, hasta 8000 caracteres, de uno en uno, con tope por sesión). Te sale un aviso **cada vez** que lo toca. Lo que traiga de tu portapapeles solo se lo manda si lo pide él; y tú no le puedes escribir en el suyo sin que lo pida.
- **Solo lo necesario.** Ratón (izquierdo, central, derecho y rueda) y las teclas normales; no se admiten la tecla de Windows, las multimedia, las de energía ni combinaciones como Ctrl+Alt+F1 o Ctrl+Alt+Supr. Todo mensaje que no encaje exactamente con el formato se descarta, y hay un tope de ritmo y de teclas a la vez.

Dónde funciona: **Windows, Linux con X11 y Linux con Wayland** (por ejemplo CachyOS con KDE Plasma o GNOME). En Wayland el sistema no deja que una aplicación maneje el escritorio por su cuenta: hay que pedírselo a través del portal de tu escritorio (`xdg-desktop-portal`), que enseña **su propio permiso** además del nuestro y un indicador mientras dure (desde el cual también se puede cortar). Por eso en Wayland:

- Hace falta que tu escritorio ofrezca ese portal (KDE Plasma y GNOME lo tienen; Hyprland y otros basados en wlroots, no). Está probado en un GNOME real. Ajustes → Diagnóstico dice «Control remoto: disponible» o por qué no.
- Solo se admite **un monitor** (con varios no hay forma de saber cuál estás compartiendo) y una pantalla entera, no una ventana.
- El atajo `Ctrl+Alt+Mayús+Esc` solo funciona si tu escritorio deja atajos globales a las aplicaciones; si no, se corta con el botón «Detener» del aviso rojo, con el botón «Detener» de una notificación del escritorio que aparece mientras dura, con el indicador de pantalla compartida del escritorio, o desconectando la red (a los 4 segundos sin señal del controlador se corta solo).
- Wayland no deja fijar la posición ni el «siempre encima» de una ventana: el aviso rojo sale donde decida el escritorio.

Otros límites: en Windows no llega a ventanas ejecutadas como administrador ni a la pantalla de permisos (UAC). Cuando la ventana de delante es una de esas, a las dos personas se les dice con claridad que Windows no deja manejarla (y cuando deja de serlo, también), en vez de que el controlador se quede sin saber por qué «no pasa nada». El teclado se envía por posición física de la tecla, no por carácter. Quien controla puede hacer en tu ordenador todo lo que harías tú: acepta solo a quien conoces y esperas.

### Compartir un puerto

Abrir un puerto de tu ordenador a otras personas es delicado, así que está pensado para que **solo lo que tú decides, con quien tú decides, mientras tú quieras**:

- **Tú confirmas, cada vez.** Al pulsar «Compartir…» sale un diálogo del propio sistema (la interfaz no puede contestarlo ni falsearlo) que dice qué puerto, con quién y qué implica. «Cancelar» es la opción por defecto. Nada se comparte sin él, y no se recuerda: al cerrar Pchat se corta todo y al abrirlo no hay nada compartido. Si el puerto es de los delicados (Docker, SSH, escritorio remoto, bases de datos, archivos de Windows…) el diálogo exige además marcar una casilla de riesgo. Y no se puede llenar la pantalla de diálogos: un máximo de intentos seguidos.
- **Solo ese puerto y solo tu propio equipo.** La aplicación se conecta únicamente a `127.0.0.1` (o `::1`) y al número de puerto que elegiste: no existe ninguna forma de pedirle otra dirección ni otro puerto. Ni tus archivos ni tu pantalla ni el resto de tu red quedan expuestos.
- **Solo quien tú elijas, y solo miembros.** Cada conexión se comprueba al abrirse: tiene que ser miembro de la sala **en ese momento**, estar en tu lista (o la sala entera, si así lo elegiste) y que lo compartido siga activo. Quien no está en la lista ni recibe la oferta, y si forzara una apertura a mano recibe una negativa idéntica a la de «eso no existe» (no se cuenta qué hay compartido). Si alguien deja de ser miembro (por una votación de expulsión) pierde al instante lo que tuviera abierto.
- **Nadie ve tu IP, ni tú la suya.** Todo viaja cifrado por la conexión directa que ya existe entre dos miembros; nunca por un tercero. Quien te usa no obtiene ningún dato nuevo de ti, y solo el número de puerto (que no es secreto) viaja en la oferta.
- **Quien recibe también decide.** Una oferta no abre nada en tu equipo: solo cuando pulsas «Usar» se abre un puerto **solo en tu propio equipo (`127.0.0.1`)**, nunca visible desde la red. Puedes ignorar todas las ofertas en Ajustes → Aplicación.
- **Límites, para que nadie te agote el equipo.** Conexiones simultáneas por persona y por puerto, ritmo de aperturas, tamaño de cada trozo y **control de flujo**: quien recibe confirma lo que ya escribió, así que ni un cliente ni un anfitrión modificados pueden hacer que el otro acumule memoria. En UDP hay límite de ritmo y los datagramas se descartan si la conexión va saturada, como haría UDP. Todo mensaje que no encaje exactamente con el formato se descarta, y quien insiste con basura se ignora un rato.
- **Qué hay que saber.** Para el programa que escucha en tu puerto, **quien se conecta llega como si estuviera sentado en tu equipo** (algunos programas dan permisos especiales a las conexiones locales: el diálogo te lo dice). En el otro lado, mientras un puerto está en uso, **cualquier programa o página web de ese equipo** puede conectarse a él: es lo mismo que pasa con cualquier servidor local, y por eso solo existe mientras lo uses. El semicierre de conexiones TCP se respeta; no se promete orden entre datagramas UDP de flujos distintos ni baja latencia si el enlace va saturado.
- **Elegir quién aloja.** Cada equipo mide su latencia con cada amigo por la propia conexión y se la cuenta a los demás (solo esos números y lo cargado que va el equipo; se puede desactivar en Ajustes → Aplicación). Para cada candidato se calcula `0,6 × lo lejos que queda el que peor lo tiene + 0,4 × la media`, con un castigo si va muy cargado, y de cada enlace se usa la más pesimista de las dos medidas, así que quedar bien mintiendo no sirve. Es una **recomendación**: no mide la subida de cada conexión ni lo potente que es cada equipo.

### En qué se diferencia de un chat con servidor

| | Chat con servidor central | Pchat |
|---|---|---|
| **Dónde están tus mensajes** | En los servidores de una empresa | En los equipos de los miembros de la sala |
| **Cuenta** | Correo, contraseña y datos personales | Ninguna: tu identidad se crea sola y solo existe en tu equipo |
| **Quién puede leerlos** | Quien administra el servicio | Solo los miembros de la sala |
| **Si el servicio cierra o cambia las reglas** | Se pierde el historial y las salas | No hay nada que cerrar: cada miembro conserva su copia |
| **Coste** | Planes de pago para archivos grandes o más calidad | Gratis, sin límites que dependan de un plan |
| **Cuando estás desconectado** | El servidor guarda lo que te pierdes | Lo recibes al coincidir con un amigo que lo tenga |
| **Tamaño** | Comunidades de miles de personas | Grupos de amigos: pensado para unas 6 personas en una llamada |
| **Permisos y moderación** | Roles, expulsiones, administradores | Sin administradores: todo se vota entre los miembros (mayoría), también quién entra, con representantes para los ausentes |

Lo que se cede a cambio de no depender de nadie, dicho claro:

- Si nadie de la sala está conectado, no hay forma de recibir lo que se escribió mientras tanto.
- Echar a alguien se vota y cambia la llave de la sala, pero esa persona se queda con lo que ya había recibido: no se puede «des-enviar». Una sala sin al menos dos miembros además del afectado no puede sancionar a nadie (entrar sí se puede votar con uno solo).
- Los mensajes directos ocultan su contenido, no su existencia: el resto de la sala puede ver que dos personas se escriben y cuándo.
- El historial, los archivos, tu identidad y las llaves de las salas se guardan **cifrados** en el disco (AES-256), con una clave que la aplicación crea sola y guarda en el llavero del sistema (Windows, macOS, Linux con llavero): no hay contraseña ni pantalla de verificación, y fuera de la aplicación son bytes sin sentido. Protege frente a copiar el disco o el perfil, o entrar con otro usuario del sistema; no frente a un programa malicioso que corra con tu mismo usuario y la sesión abierta. En Linux sin llavero la clave queda en un archivo junto a los datos: solo evita lecturas casuales (Ajustes, Diagnóstico lo indica). Lo que ya tenías en claro se cifra solo al actualizar.
- **Copia de seguridad de la cuenta**: tu identidad vive en este equipo y la clave del cifrado del disco, en su llavero; si cambias de PC o reinstalas, sin copia serías otra persona para tus amigos. En Ajustes → Mi cuenta → «Guardar una copia…» se crea un único archivo `.humblebackup` con tu identidad, tu avatar y las llaves de tus salas, cifrado con una frase (la que propone la aplicación, de 100 bits, o una tuya de 10 caracteres o más). Para restaurarla, en la pantalla de bienvenida del equipo nuevo pulsa «Restaurar una copia de seguridad», escribe la frase y elige el archivo: vuelves a ser la misma persona en tus salas, sin nuevas votaciones, y el historial te lo devuelven tus amigos al conectar. La aplicación te lo recuerda una vez a los 3 días de uso si no tienes copia, y al mes de la última; si una sala renovó su llave después de tu copia, restaura dentro de los 30 días siguientes (después tendrás que pedir el código nuevo a un amigo). También guarda a quién has verificado. Sin la frase la copia no se puede abrir y nadie puede recuperarla.
- El audio del sistema al compartir pantalla solo existe en Windows y puede incluir las voces de la llamada. En Wayland la tecla global de pulsar para hablar puede no funcionar.

## Servicios externos

Gratuitos, sin cuenta ni clave. Ninguno ve mensajes, audio ni vídeo. Hace falta conexión a Internet.

| Servicio | Para qué |
|---|---|
| Nodos de arranque de la red de Hyperswarm | Que las aplicaciones se encuentren |
| Servidores STUN de Google, Cloudflare y Twilio | Averiguar la dirección pública para las llamadas |
| GitHub | Avisar de versiones nuevas y descargarlas |
| Las páginas que enlazas | Solo quien envía el enlace visita la página, una vez, para la vista previa |
| YouTube (solo si usas «Escuchar juntos») | Quien busca o añade una canción consulta su título; quien escucha abre YouTube en la ventana oculta, que ve su dirección y qué vídeo es, pero no la sala ni la llamada |

Para no depender de los públicos, `node scripts/own-node.js --host <IP pública>` en un equipo con IP pública genera un `network.json` (admite también un servidor TURN) que se coloca en la carpeta de datos de la aplicación.

## Desarrollo

Para quien quiera ejecutar o modificar el código (los usuarios no necesitan nada de esto). Requisitos: Node.js 22 y Git.

```bash
git clone https://github.com/SergioGuillenRuiz/HumbleChat.git
cd Pchat
npm install
npm start            # ejecutar sin compilar
npm run verify       # todas las pruebas (con Electron real)
npm run dist:public  # instaladores sin llave de sala, para publicar
```

`npm run dist:all` compila Linux y Windows (`dist:win` hay que ejecutarlo desde Windows) e incluye dentro la llave de la sala (`group.key`): es para uso privado, no lo publiques. Las versiones se publican con el flujo «Nueva versión» de GitHub Actions.
