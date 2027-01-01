# Runbook de alertas comerciales

Por defecto, cada ambiente conserva los logs estructurados, el tema SNS y la suscripción condicional. Se omiten las alarmas, los filtros de métricas de facturación y el encabezado EMF que genera métricas personalizadas. Sin alarmas automáticas, el equipo debe revisar manualmente los errores, las colas y los registros de cada servicio. La verificación de la suscripción por sí sola no completa GATE-100.

Para restaurar el perfil de pago de un ambiente, usa el contexto CDK `-c enablePaidMonitoring=true` en la síntesis y el despliegue de ese ambiente. La salida `CommercialSyntheticAlarmName` vale `disabled` mientras esté apagado. Los siguientes inventarios y las pruebas de notificación corresponden al perfil de pago.

## Lectores de colas bajo demanda

Se mantienen las colas, las colas de mensajes fallidos, las funciones y los reintentos configurados. Los lectores de cierre de cuenta de `dev` y `test` quedan en pausa por defecto. El lector de facturación de `dev` también queda en pausa. Producción y el lector de facturación de `test` siguen activos.

Antes de probar cierres de cuenta, activa `-c enableNonProdClosureWorker=true` en el ambiente de prueba. Para probar eventos de facturación en desarrollo, activa `-c enableDevBillingWorker=true`. También puedes habilitar temporalmente cada origen de eventos en Lambda. Verifica que esté activo antes de enviar trabajo. Los productores y conciliadores siguen disponibles, pero los mensajes en espera pueden vencer durante una pausa. Revisa los mensajes visibles, en vuelo, diferidos y fallidos antes de pausar otra vez. No vacíes las colas manualmente.

## Propiedad y configuración

El owner operativo mantiene un secreto de GitHub Environment llamado `ALARM_NOTIFICATION_EMAIL` en `dev`, `test` y `prod`. El workflow oficial lo valida y enmascara antes de `cdk diff` y `cdk deploy`, y lo entrega sólo como parámetro CloudFormation `AlarmNotificationEmail` con `NoEcho`; no se incorpora al contexto CDK, al template ni a `cdk.out`. Un despliegue oficial falla si falta o si su formato no es válido.

Cada stage crea el topic `roadmap-commercial-alerts-${stage}` con transporte TLS obligatorio, una sola suscripción email cuando se proporciona el secreto y este inventario deliberadamente acotado:

| Stage | Base | Facturación | Total | Señales base |
| --- | ---: | ---: | ---: | --- |
| `dev` | 2 | 5 | 7 | API 5xx y la alarma sintética |
| `test` | 1 | 5 | 6 | Alarma sintética |
| `prod` | 12 | 14 | 26 | Lambda `Errors` de `pre-signup` y `post-confirmation`, API 5xx, edad de la cola de cierre, mensajes visibles en su DLQ, `ConfigurationDrift`, `CommercialConfigurationUnavailable`, cuatro alarmas de sincronización y la alarma sintética |

En `dev` y `test`, las cinco alarmas de facturación cubren mensajes visibles en la DLQ, edad de la cola, eventos pendientes, atraso de conciliación y errores de Stripe. Para QA, consulta `AWS/Lambda` → `Errors` por función y las métricas de firma, configuración, suscripciones duplicadas, conflictos de asociación y cierres bloqueados en `RoadMap2U/Billing/<stage>`. En `prod`, esas nueve señales también tienen alarmas.

Las dos alarmas SQS de facturación usan periodos de un minuto. Las demás usan cinco minutos. Todas tratan los datos faltantes como `notBreaching` y usan el topic de su stage. Con el perfil de pago, el workflow usa la alarma sintética para comprobar el canal después del despliegue.

No se crean alarmas `Duration`: el máximo de una sola invocación lenta resulta ruidoso y no representa por sí mismo una falla para el usuario. Las invocaciones que realmente fallan permanecen cubiertas en producción por Lambda `Errors`, API 5xx o los logs estructurados.

No se crean alarmas matemáticas de DynamoDB. La combinación anterior de `ThrottledRequests` y `SystemErrors` sumaba diez series `TableName` + `Operation` por alarma y por tabla, aunque el tráfico fuera mínimo. Los reintentos recuperados no requieren una alerta; si la operación finalmente falla, la falla queda en Lambda `Errors`, API 5xx o los logs estructurados. `TransactionConflict` tampoco mantiene una alarma fija: los conflictos esperados se responden y diagnostican mediante la respuesta de aplicación y sus logs. No sustituyas estas alarmas por métricas con `TableName` solamente, porque DynamoDB no publica así `ThrottledRequests` ni `SystemErrors`. Referencia operativa: [métricas y dimensiones de DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/metrics-dimensions.html).

HTTP API no publica una métrica nativa separada para 429: su [inventario oficial](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-metrics.html) incluye `4xx`, `5xx`, `Count`, latencias y datos procesados. No se inventa `Throttles`, `ThrottleCount` ni `429`, y usar `4xx` mezclaría throttling con autenticación y otros errores de cliente. Queda como gap concreto añadir un productor sanitizado de conteo 429 desde access logs antes de afirmar cobertura específica de throttling HTTP.

## Confirmación y prueba sintética

1. La persona dueña del correo acepta la invitación SNS recibida. Mientras la suscripción muestre `PendingConfirmation`, el deploy oficial se detiene.
2. El workflow verifica exactamente una suscripción email confirmada mediante `ListSubscriptionsByTopic` sobre el topic del stage.
3. Si la salida del stack vale `disabled`, termina aquí y registra que solo se comprobó la suscripción. Con el perfil de pago, el workflow cambia temporalmente `roadmap-commercial-${stage}-synthetic` a `ALARM`, verifica el estado con `DescribeAlarms`, deja una ventana para la notificación y la devuelve a `OK`.
4. El owner confirma fuera de banda la recepción del correo y guarda sólo evidencia sanitizada. La ejecución local y el cambio de estado por sí solos no completan GATE-100.

El workflow y sus roles IAM no reciben `sns:Publish` ni `cloudwatch:PutMetricData`: el rol OIDC sólo puede listar las suscripciones del topic exacto y describir/cambiar el estado de la alarma sintética exacta. La policy de recurso del topic sí permite `sns:Publish` exclusivamente al principal `cloudwatch.amazonaws.com`, condicionado a la cuenta y al prefijo de alarmas del mismo stage; sin esa concesión CloudWatch no podría entregar alertas.

## Métricas EMF

`emitCommercialMetric` acepta únicamente métricas comerciales y stages allowlisted y no recibe request IDs, usuarios, correos, cuerpos ni códigos. El `CommercialConfigBroker` emite `CommercialConfigurationUnavailable` ante una respuesta 503.

### Sincronización

Con el perfil de pago, el router emite `RoadMap2U/Sync` en los tres ambientes con dimensiones fijas `stage` y `route`. La ruta vale `changes` para `GET /v1/sync/changes` o `push` para `POST /v1/sync/push`. El evento solo incluye la latencia en milisegundos y un contador de respuestas 5xx. Excluye cuerpos, identificadores, parámetros, credenciales y contenido del bosque.

En PROD, el canal existente alerta por p95 de al menos 1.500 ms en `changes` o 2.500 ms en `push`, y por tres o más respuestas 5xx en cualquiera de las dos rutas. Cada alarma exige que su umbral se cumpla en dos de los últimos tres periodos de cinco minutos. Son umbrales iniciales para revisar con datos reales. La latencia mide el procesamiento en el router. La alarma general de API 5xx conserva cobertura de fallos de API Gateway, incluidos los que impiden que el router termine. Los conflictos 4xx siguen fuera del contador.

`instrumentHandler` conserva los eventos estructurados `invocation.started`, `invocation.succeeded` e `invocation.failed`, pero no emite las series personalizadas `InvocationSucceeded` ni `InvocationFailed`: Lambda ya publica `Invocations` y `Errors` de forma nativa. Esto evita una serie por servicio y resultado en cada stage sin perder el rastro correlacionado en logs.

Los lectores runtime de flags de sincronización, capacidades sociales y acceso patrocinado inyectan `emitCommercialMetric(metric, stage)` en `CommercialFlagsResolver`. Con el perfil de pago, `ConfigurationDrift` conserva una alarma fija sólo en `prod`; en `dev` y `test` la métrica y los logs siguen disponibles para diagnóstico sin sumar otro costo mensual de alarma.

## Respuesta

- Lambda/API/SQS: revisar el recurso y el request ID en logs estructurados, sin copiar PII al incidente; para DynamoDB partir de la falla Lambda/API correlacionada.
- `CommercialConfigurationUnavailable`: mantener issuance, redemption y payments apagados; lectura y operaciones seguras siguen la matriz fail-closed.
- `ConfigurationDrift`: detener el avance de flags, comparar la revisión autoritativa y corregir antes de reanudar el rollout.
- DLQ o cola envejecida: seguir el runbook de cierre reanudable y no borrar mensajes manualmente sin evidencia.
