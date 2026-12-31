# GTB API (Modbus TCP -> HTTP)

API Node.js pour lire un compteur via le convertisseur Waveshare RS485-to-POE-Eth(B) et exposer les mesures en REST.

## Historique CTA CORRIGO

La collecte est **optionnelle et desactivee par defaut**. Elle tourne dans
GTBApi toutes les **60 secondes**, meme portail ferme, et archive les douze
mesures FC04 du profil `corrigo-etd2` dans `public.mesures_rs485` :
quatre temperatures (Celsius), deux debits (m3/h), deux pressions (Pa) et
deux signaux de vannes (V), la commande echangeur Y2 `exchanger_signal_v` (V)
et le rendement thermique calcule `exchanger_efficiency_percent` (%).
Aucune commande, consigne, modification de
configuration, FC02/FC03 supplementaire ou acquittement d'alarme n'est envoye.
Les lectures directes du portail restent independantes et partagent la
serialisation Modbus par passerelle dans le processus GTBApi.

Les cibles viennent exclusivement des objets Capteur/Compteur sauvegardes :
profil CORRIGO, passerelle du meme batiment, port et Unit ID explicites,
code site du batiment et **`history_sensor_id` explicite**. Un Unit ID ne
devient jamais automatiquement un identifiant historique. Une CTA sans
identifiant historique reste uniquement en lecture directe.

Cible souhaitee : **10.107.31.4, Unit ID 100, capteur_id historique 100,
site CORDON_SMB**. Le port TCP est celui de la passerelle sauvegardee.
Dans le portail mis a jour, ouvrir **Administration > Zones et equipements**,
modifier la CTA, renseigner **capteur_id de l'historique = 100**, verifier
passerelle/Unit ID/profil et enregistrer. Aucun choix de serie n'est requis.

Un doublon de placement du meme appareil n'est collecte qu'une fois.
Des identites historiques ou cibles physiques ambiguës sont refusees.
Un verrou PostgreSQL et la verification de la minute deja archivee evitent
les doubles passages entre instances. Les douze mesures d'un releve ont le
meme horodatage UTC et sont inserees en une transaction : une erreur annule
le releve entier. Une erreur de lecture ne copie aucune ancienne valeur et
n'insere ni zero ni mesure fictive. Un intervalle deja partiellement archive
est signale, pas complete aveuglement. Les anciens releves ne sont ni modifies
ni reconstitues ; les courbes commencent a la mise en service.
Les nouveaux signaux commencent au prochain releve complet apres deploiement :
les anciennes minutes a dix ou onze champs ne sont pas completees a posteriori.
Si le redemarrage intervient pendant une minute deja archivee sans ces champs,
`INCOMPLETE_INTERVAL` peut etre signale jusqu'a la minute suivante.

La table doit permettre plusieurs mesures nommees au meme instant pour un
capteur. En cas de contrainte incompatible, le releve est annule : verifier
le schema existant avant d'adapter une contrainte, sans supprimer de donnees.
Ne pas faire fonctionner une autre collecte du meme capteur en parallele.

### Deploiement sans nouvelle migration

Les migrations batiment et `portailgtb/database/001_history.sql` doivent
deja etre installees. Si Historique fonctionne pour 1 et 10, il n'y a pas
de nouvelle migration a appliquer pour cette collecte. Sauvegarder la base,
puis mettre a jour les deux projets et le portail :

```bash
git -C /home/pierre/dev/gtbapi pull --ff-only &&
git -C /home/pierre/dev/portailgtb pull --ff-only &&
pm2 restart cordongtb --update-env
```

Accorder les droits au PGUSER reel de GTBApi, de preference distinct d'un
compte web en lecture seule :

```bash
cd /home/pierre/dev/gtbapi &&
API_PGUSER=$(node --env-file-if-exists=.env -p 'process.env.PGUSER || ""') &&
test -n "$API_PGUSER" &&
sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 -v history_role="$API_PGUSER" <<'SQL'
GRANT USAGE ON SCHEMA public TO :"history_role";
GRANT SELECT ON public.gtb_objects, public.gtb_buildings TO :"history_role";
GRANT SELECT, INSERT ON public.mesures_rs485 TO :"history_role";
SQL
```

Conserver au portail son droit SELECT sur `mesures_rs485`, sans nouveau droit
d'archivage. Les deux applications doivent utiliser **la meme base PostgreSQL**.
Le fichier `ecosystem.dev.config.js` cible `gtb_db_restore` : ne pas confondre
sa configuration de developpement avec la base de production `gtb_db`.

Apres avoir enregistre l'identifiant historique de la CTA dans le portail,
configurer dans `.env` de GTBApi, en conservant les acces `PG*` :

```dotenv
CORRIGO_HISTORY_ENABLED=true
CORRIGO_HISTORY_SUBNET=10.107.31
```

Pas de nouveau jeton `MEASUREMENTS_API_KEY` requis. Redemarrer et verifier :

```bash
pm2 restart gtb-api --update-env &&
curl -sS http://10.62.20.49:7001/api/v1/corrigo-history/status
```

Verifier que `database` indique bien la base du portail, puis attendre le
premier passage reussi : `enabled=true`, `sources=1`,
`last_run` recent et `error=null`. Puis Ctrl+F5, ouvrir **Historique > Details**,
actualiser le catalogue, choisir **CORDON_SMB > 10.107.31.4 > 100** et afficher.
La liste reste fondee sur les donnees reellement archivees ; aucun 100 vide
n'est ajoute artificiellement.

Verification SQL en lecture seule :

```sql
SELECT mesure, unite, count(*) AS releves, max(time) AS dernier_releve
FROM public.mesures_rs485
WHERE site='CORDON_SMB' AND waveshare_ip='10.107.31.4'::inet AND capteur_id=100
GROUP BY mesure, unite ORDER BY mesure;
```

Diagnostic : `pm2 logs gtb-api --lines 80 --nostream | grep 'CORRIGO history'`.
Les tests `test/corrigo-history.test.js` utilisent PostgreSQL isole et des
lectures simulees, sans contacter la CTA.

## Collecte d'energie importee pour les projections de cout

La collecte est **optionnelle et desactivee par defaut**. Apres installation
de `database/018_energy_collection.sql`, configurer :

```dotenv
ENERGY_COLLECTION_ENABLED=true
ENERGY_COLLECTION_SUBNET=10.107.31
```

Le moteur tourne toutes les **60 secondes**, meme portail ferme. Il lit
uniquement `active_power_w` et `import_energy_kwh` des objets enregistres sur
le plan (`sensor` ou `meter`, reseau `electricity`), avec profil
`lettel-mcx4-300ct-m` ou `eastron-sdm120ct`, passerelle et Unit ID sauvegardes.
Les autres profils ne sont pas lus par cette collecte. Maximum 200 cibles.
Le sous-reseau valide est impose cote serveur ; aucune cible n'est fournie
par un navigateur. Aucune commande, changement d'adresse ou remise a zero
n'est effectue. Les connexions Modbus sont serialisees par passerelle pour
eviter de chevaucher les lectures directes du portail.

Les deux index de collecte sont propres aux **cibles physiques**
IP/port/Unit ID/profil, pas au nom du compteur ni a son numero d'inventaire.
Une cible partagee par des objets est lue une seule fois par passage.
Changer de passerelle, d'adresse ou de profil utilise une autre serie ;
les anciennes donnees ne sont pas rattachees arbitrairement a cette nouvelle
cible. Un remplacement de materiel sur la meme adresse reste a gerer comme
une nouvelle installation ; les diminutions d'index sont signalees comme
une remise a zero/changement de compteur par les projections.

PostgreSQL conserve les releves dans `gtb_energy_sources` et
`gtb_energy_readings`, en UTC, avec cle unique cible/instant. Une erreur de
lecture produit un releve en erreur, sans copie de la valeur precedente.
Les releves ne sont pas purges automatiquement. Ils ne modifient ni
`mesures_rs485`, ni les identifiants historiques existants : cette collecte
sert a la rubrique Energie et aux projections sur le plan, pas au catalogue
historique RS485 existant. Les anciennes lectures non archivees ne peuvent
pas etre reconstruites. Les 7 jours de reference commencent a la mise en service.

Le processus n'effectue pas deux passages simultanes. Un verrou PostgreSQL
empeche une seconde instance d'envoyer les memes lectures periodiques.
`GET /api/v1/energy/status` expose uniquement l'etat, le dernier passage,
l'intervalle et un message d'erreur general, sans secrets. Un passage peut
prendre plus de 60 s si le bus est lent ; le suivant n'est pas superpose.
Les erreurs de connexion/lecture sont journalisees et restent explicites.

### Installation manuelle des couts electriques (deux depots)

Sauvegarder `gtb_db`. Les migrations batiment existantes doivent etre installees.
Les deux scripts 018 sont differents : collecte dans GTBApi, tarifs dans le portail.
Ne les appliquer qu'une seule fois, sans les confondre avec la migration 017
du pilotage thermostatique.

```bash
git -C /home/pierre/dev/gtbapi pull --ff-only &&
git -C /home/pierre/dev/portailgtb pull --ff-only &&
sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 < /home/pierre/dev/gtbapi/database/018_energy_collection.sql &&
sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 < /home/pierre/dev/portailgtb/database/018_electricity_prices.sql
```

Depuis le repertoire GTBApi, accorder les droits au PGUSER reel :

```bash
cd /home/pierre/dev/gtbapi &&
API_PGUSER=$(node --env-file-if-exists=.env -p 'process.env.PGUSER || ""') &&
test -n "$API_PGUSER" &&
sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 -v energy_role="$API_PGUSER" <<'SQL'
GRANT USAGE ON SCHEMA public TO :"energy_role";
GRANT SELECT ON public.gtb_objects TO :"energy_role";
GRANT SELECT, INSERT, UPDATE ON public.gtb_energy_sources TO :"energy_role";
GRANT SELECT, INSERT ON public.gtb_energy_readings TO :"energy_role";
GRANT USAGE, SELECT ON SEQUENCE public.gtb_energy_sources_id_seq TO :"energy_role";
SQL
```

Puis accorder les droits au PGUSER reel du portail :

```bash
cd /home/pierre/dev/portailgtb &&
PORTAL_PGUSER=$(node --env-file-if-exists=.env -p 'process.env.PGUSER || ""') &&
test -n "$PORTAL_PGUSER" &&
sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 -v portal_role="$PORTAL_PGUSER" <<'SQL'
GRANT SELECT ON public.gtb_energy_sources, public.gtb_energy_readings TO :"portal_role";
GRANT SELECT, INSERT, UPDATE ON public.gtb_electricity_prices TO :"portal_role";
SQL
```

Configurer les variables de collecte dans `.env` de GTBApi (conserver `PG*`),
puis `pm2 restart gtb-api --update-env` et `pm2 restart cordongtb --update-env`.
Ctrl+F5, ouvrir **Supervision > Energie**, saisir le tarif **HT par kWh**
du contrat du batiment pour l'annee civile, enregistrer. Pas de nouveau jeton
necessaire pour l'etat de collecte. Aucun tarif du fournisseur n'est telecharge
automatiquement ; le prix du contrat est saisi explicitement.

Tests : `node --test test/energy.test.js`, avec moteur PostgreSQL isole et
lectures Modbus simulees. Aucun compteur de production n'est contacte.

## Compteur LETTEL MCX4-300CT-M

Profil **`lettel-mcx4-300ct-m`**, compteur MID a raccordement par TC /1A ou /5A.
La source est la [fiche fabricant MCX4-30XCT](https://lettel.com/fr/produit/compteur-modbus-tc-mcx4-30xct/)
et sa [table Modbus officielle](https://lettel.com/wp-content/uploads/2026/03/MCX4_table_modbus_fr.pdf)
(pp. 1-4 et exemple p. 17). Elle ne doit pas etre remplacee par les adresses
d'un Eastron ou d'une autre variante MCX.

Lecture uniquement **FC04** (`input`), adresses PDU zero-based, deux registres
par mesure, **float32 IEEE 754 big-endian, mot fort en premier**. L'exemple
fabricant `43 66 33 34` est decode en environ 230,2 V. Ne pas soustraire 1
aux adresses de cette table. Pas de FC03 de configuration, de changement
d'adresse, d'ecriture des rapports TC/PT ou de remise a zero des index.

Les 37 champs couvrent :
- tensions, courants, puissances active/reactive/apparente et facteurs de
  puissance L1/L2/L3 ;
- tensions composees L1-L2/L2-L3/L3-L1, frequence et puissances totales ;
- somme/moyenne des courants, tension simple moyenne et courant du neutre ;
- energies actives importee/exportee/totale (`0x0500/02/04`), energies
  reactives importee/exportee/totale (`0x0508/0A/0C`) et apparente (`0x0510`).

Les champs totaux reprennent les noms existants `active_power_w`,
`import_energy_kwh`, etc. `voltage_v` est ici la **moyenne des tensions simples**
et `current_a` la **moyenne des courants** ; `total_current_a` est leur somme.
Les champs de phase sont `voltage_l1_v`, `current_l1_a`,
`active_power_l1_w`, `reactive_power_l1_var`, `apparent_power_l1_va`,
`power_factor_l1`, etc. La puissance est en W/var/VA, les energies en
kWh/kvarh/kVAh : aucune multiplication TC/PT supplementaire n'est appliquee
aux mesures deja fournies par le compteur. Verifier le rapport et le sens
des TC configures dans le materiel en comparant avec son afficheur.
Les energies importee/exportee et leur somme ne sont pas un index net.
Les valeurs negatives et zero sont conservees ; reponse mal formee ou float
non fini => erreur explicite, sans succes partiel ni valeur fictive.

Cible confirmee pour le site : passerelle **10.107.31.5:4196**, compteur **ID 3**.
Le profil conserve l'adresse usine par defaut 1 pour les autres installations ;
**toujours preciser `unitId=3` pour ce compteur**. Les parametres RS485 de la
passerelle doivent correspondre au compteur (table : 9600 bauds par defaut,
parite et bits de stop configurables).

```bash
curl --fail-with-body 'http://127.0.0.1:7001/api/v1/meter/read-profile?host=10.107.31.5&port=4196&unitId=3&profile=lettel-mcx4-300ct-m'
```

Le port HTTP 7001 correspond au service GTBApi du site ; adapter uniquement
si sa configuration differe. Mettre a jour les deux depots et redemarrer
`gtb-api` et `cordongtb`, puis Ctrl+F5. Aucune migration PostgreSQL ou
dependance nouvelle. Le portail charge automatiquement le profil expose par
GTBApi ; son changement ajoute les libelles francais pour les mesures par phase.
Les tests utilisent une reponse Modbus simulee avec les adresses officielles,
pas le compteur de production : verifier la premiere lecture sur le materiel.

## Thermostats NodOn : API et calendrier optionnels

Le service de pilotage est **desactive par defaut**. Il ne concerne que les
profils `NodOn-TRV-8-1-00` / `TRV-8-1-00` du tenant configure dans
`LORAWAN_TENANT_ID`. Les autres equipements et les lectures LoRaWAN/Modbus
restent independants. Le portail expose l'interface **Supervision > Thermostats**,
sous Impact ; il utilise cette meme API cote serveur.

### Installation manuelle et activation

1. Sauvegarder la base partagee `gtb_db`. Les migrations du portail jusqu'a
   016 doivent deja etre installees. Mettre a jour GTBApi, puis :

   ```bash
   cd /home/pierre/dev/gtbapi &&
   git pull --ff-only &&
   npm ci --omit=dev &&
   sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 < database/017_thermostats.sql
   ```

   La migration est dans **ce depot GTBApi**, qui execute le moteur de commande.
   Elle cree uniquement les plannings, commandes et journaux ; elle n'active
   aucun robinet et n'envoie aucun downlink. Ne l'appliquer qu'une seule fois.

2. Donner les droits au **PGUSER reel de GTBApi** (pas un nom de role d'exemple).
   Depuis ce meme dossier, la commande suivante ne lit que le nom du role :

   ```bash
   API_PGUSER=$(node --env-file-if-exists=.env -p 'process.env.PGUSER || ""') &&
   test -n "$API_PGUSER" &&
   sudo -u postgres psql -d gtb_db -v ON_ERROR_STOP=1 -v control_role="$API_PGUSER" <<'SQL'
   GRANT USAGE ON SCHEMA public TO :"control_role";
   GRANT SELECT ON public.gtb_lorawan_devices, public.gtb_lorawan_events,
     public.gtb_lorawan_measurements, public.gtb_objects, public.gtb_buildings,
     public.gtb_floors TO :"control_role";
   GRANT SELECT, INSERT, UPDATE ON public.gtb_thermostats,
     public.gtb_thermostat_commands TO :"control_role";
   GRANT SELECT, INSERT ON public.gtb_thermostat_audit TO :"control_role";
   GRANT USAGE, SELECT ON SEQUENCE public.gtb_thermostat_commands_seq_seq,
     public.gtb_thermostat_audit_id_seq TO :"control_role";
   SQL
   ```

   Le role du portail n'a pas besoin de nouveaux droits sur ces tables,
   sauf s'il est aussi le compte utilise par GTBApi.

3. Generer un jeton prive aleatoire (par exemple `openssl rand -hex 32`).
   Dans le fichier `.env` du serveur GTBApi :

   ```dotenv
   THERMOSTATS_ENABLED=true
   THERMOSTAT_API_TOKEN=
   ```

   Remplir la valeur vide avec le jeton genere. Conserver la collecte
   `LORAWAN_ENABLED=true`, ses parametres `LORAWAN_*` et la connexion `PG*`.
   La cle gRPC ChirpStack doit autoriser **Get Device, Get Application,
   Get Queue et Enqueue** pour ce tenant, en plus de la collecte existante.
   Utiliser TLS pour gRPC distant et HTTPS ou un reseau prive/VPN entre les
   services : les jetons ne doivent pas traverser Internet en clair.

4. Dans `.env` du portail, mettre **le meme jeton** dans
   `GTB_THERMOSTAT_API_TOKEN`, puis mettre a jour et redemarrer les deux services :

   ```bash
   pm2 restart gtb-api --update-env
   git -C /home/pierre/dev/portailgtb pull --ff-only &&
   pm2 restart cordongtb --update-env
   ```

5. Ctrl+F5, ouvrir **Thermostats** avec un compte administrateur. Verifier
   les dates, les consignes et le robinet selectionne avant de cocher
   **Autoriser le pilotage et appliquer ce planning** puis enregistrer.
   Sans cette activation individuelle, le moteur ne commande rien.
   Une premiere mise en service doit etre verifiee sur le radiateur reel.

### API protegee

Toutes les routes sous `/api/v1/thermostats` exigent
`Authorization: Bearer <THERMOSTAT_API_TOKEN>`. Cette protection est
independante des API Modbus historiques. Ne jamais exposer le jeton au navigateur.
Le portail ajoute les controles de session et reserve les ecritures a
`GTB_ADMIN_LOGINS`. `X-Thermostat-Actor` est un libelle d'auteur declare par
le client de confiance, pas une authentification supplementaire ; le portail
le remplace par le login de sa session.

| Methode / chemin | Usage |
|---|---|
| GET `/status` | Activation globale, dernier passage du moteur et erreurs |
| GET `/` | Robinets, placement, revision, planning, derogation et consigne remontee |
| GET `/:devEui/journal` | 50 dernieres commandes et 50 dernieres modifications |
| PUT `/:devEui/settings` | `{revision,request_id,enabled,settings}` |
| POST `/:devEui/override` | `{revision,request_id,setpoint,until}` |
| POST `/:devEui/resume` | `{revision,request_id}` : terminer la derogation |
| POST `/:devEui/retry` | `{revision,request_id}` : redemander la consigne actuelle |

`request_id` est un UUID neuf par intention utilisateur. Reutiliser le meme
UUID et le meme corps apres une perte de reponse est idempotent. Un meme UUID
pour un autre corps/auteur est refuse. `revision` est celle du GET precedent
(0 avant le premier enregistrement). Un conflit retourne 409, une cible
inconnue 404, une consigne/plage invalide 400/422 ; pas de retour de succes fictif.
Une fin de derogation `until` ISO 8601 avec decalage est obligatoire, entre
une minute et sept jours dans le futur. Aucun payload HEX, hote ou tenant
arbitraire n'est accepte comme commande.

Les consignes sont comprises entre **7,5 et 28,5 C**, par pas de **0,5 C**.
`settings` contient :

```json
{
  "timezone": "Europe/Paris",
  "comfort": 21,
  "reduced": 16,
  "week": [
    [{"start":480,"end":1080}],
    [{"start":480,"end":1080}],
    [{"start":480,"end":1080}],
    [{"start":480,"end":1080}],
    [{"start":480,"end":1080}],
    [],
    []
  ],
  "exceptions": [{"date":"2026-12-25","periods":[]}]
}
```

Les jours vont du lundi au dimanche ; les minutes sont comptees depuis
minuit (480 = 08:00, 1080 = 18:00). Debut inclus, fin exclue. Maximum six
plages sans chevauchement par jour et vingt exceptions sans date dupliquee.
Une exception remplace toute la journee. Vide = Reduit ; 0-1440 = Confort
toute la journee. Une plage traversant minuit doit etre repartie sur deux jours.
Le fuseau Europe/Paris est impose ; les changements heure d'ete/hiver sont
pris en compte. Le dernier override accepte remplace le precedent, puis le
planning redevient applicable exactement a son expiration.

### Transmission, expiration et confirmation

Le moteur tourne toutes les **30 secondes**, sans navigateur ouvert. Il
utilise les verrous PostgreSQL par appareil : une seconde instance du service
ne doit pas envoyer la meme intention. Une intention est enregistree **avant**
l'appel reseau ; un crash ou delai depasse reste explicitement incertain.

La commande binaire est **F5 seule (8 octets)**, uniquement l'octet de consigne,
tous les autres parametres a `80`, **sans F4 ajoutee a la trame**. Par exemple,
21 C donne `F5 80 80 2A 80 80 80 80`. La confirmation reste basee sur les
uplinks du thermostat ; aucun second downlink de relecture n'est ajoute.
Lors des essais sur une tete radio 0.4.31, F5 seule a fait remonter la nouvelle
consigne, contrairement a la trame combinee F5+F4. Port 2, classe A,
non confirme, non prechiffre ; aucun FF, fermeture forcee, changement de mode
ou d'intervalle radio. L'identite appareil/application/profil/tenant est
reverifiee via gRPC avant chaque nouvel envoi.

Le service ne vide **jamais** la file ChirpStack. Si elle contient deja une
commande non expiree, meme une lecture manuelle, la nouvelle consigne attend
son traitement ou son expiration. Une derogation plus recente remplace
l'intention serveur mais ne peut pas retirer une commande deja partie.
Un envoi incertain bloque les nouveaux envois jusqu'a sa date limite.

Chaque item de file a une expiration, **au plus tard dans dix minutes** et
avant tout changement de plage/fin de derogation plus proche. Le serveur
ChirpStack doit prendre en charge `DeviceQueueItem.expires_at` ; conserver
l'API v4 compatible avec le SDK installe. Le service n'utilise pas FlushQueue.
Ne pas piloter simultanement les consignes depuis une autre automatisation
ou manuellement dans ChirpStack.

Une reponse HTTP **202 signifie accepte**, pas applique. Le journal distingue
`dispatching`, `queued`, `unknown`, `expired` et `observed`.
**Observed** signifie qu'un uplink frais a rapporte la meme consigne apres
l'intention et avant son expiration ; ce n'est pas une preuve de chauffe
physique ni un acquittement de transaction materielle.
Une seule tentative est faite par plage/revision, sans spam de downlinks.
Apres expiration ou echec, corriger la cause et utiliser **Redemander la consigne
actuelle**, ou attendre le prochain changement de plage. Les changements
locaux sur le robinet ne sont pas ecrases toutes les trente secondes.

Pour deployer la correction F5 seule sur un service thermostats deja installe,
aucune nouvelle migration, dependance ou variable n'est necessaire :

```bash
cd /home/pierre/dev/gtbapi &&
git pull --ff-only &&
pm2 restart gtb-api --update-env
```

Le redemarrage ne renvoie pas une intention deja journalisee. Apres verification
que la file ChirpStack est vide, reactiver et enregistrer le planning s'il a ete
suspendu pour le test ; s'il est deja actif, utiliser une seule fois
**Redemander la consigne actuelle**, ou attendre le prochain changement de plage.
Verifier ensuite la consigne dans un nouvel uplink. Une commande deja en file
n'est pas remplacee ni supprimee par ce deploiement.

La desactivation individuelle arrete les **nouveaux** envois et termine la
derogation, mais ne coupe pas le chauffage et ne supprime pas une commande deja
en file. Celle-ci peut encore partir avant son expiration. La tete conserve
sa derniere consigne lorsque le serveur ou la radio est indisponible : la
reprise Reduit n'est pas garantie par une programmation embarquee.
Choisir des consignes et protections locales adaptees au site ; ne pas
utiliser cette programmation comme un dispositif de securite antigel.

Tests : `node --test test/thermostats.test.js`. Le moteur SQL isole PGlite est
une dependance de developpement uniquement. Les tests ne commandent aucun
robinet reel et couvrent autorisation, revisions, changements d'heure, expiration,
file occupee, resultat incertain, relecture et bytes du protocole.

## Carte STM8 quatre relais

Le profil `stm8-4relay` cible le firmware compatible avec
[la variante STM8 quatre relais de modbus_relay](https://github.com/eddyem/eddys_snippets/tree/master/modbus_relay).
Il ne couvre pas automatiquement toutes les cartes STM8/N76E003 : verifier la
table Modbus du vendeur. La compatibilite de la carte photographiee reste a
confirmer sur materiel. Aucun registre interne UART/GPIO du microcontroleur
n'est expose par ce profil.

- Lecture `GET /api/v1/meter/read-profile?host=...&port=4196&unitId=1&profile=stm8-4relay` :
  FC01, coils 0 a 3, resultat `relay_1` a `relay_4` avec valeurs 0/1.
- Commande `POST /api/v1/meter/write-relay`, JSON strict :
  `{"host":"10.107.31.5","port":4196,"unitId":1,"profile":"stm8-4relay","relay":1,"state":true,"commandConfirmed":true}`.
  `relay` va de 1 a 4, `state` est un booleen. Lecture prealable, puis FC05
  a l'adresse `relay - 1`, une seule fois, puis relecture FC01.
  `verified: true` confirme l'etat logique, pas la position physique du contact.
- Un echec apres tentative d'ecriture donne HTTP 502 : l'etat peut avoir change.
  Ne pas repeter automatiquement ; relire et verifier avant de recommander.
  Une autre commande simultanee sur la meme passerelle est refusee (409).
- Aucune commande globale, broadcast, changement d'adresse ou debit.
  Configurer la passerelle selon la documentation du firmware (l'utilitaire cite
  utilise par defaut 9600 bauds, 8N1, adresse 1), sans changement automatique.
  Le transport reste Modbus TCP via la passerelle existante, pas UART TTL direct.

Les entrees IN1 a IN4 ont une lecture independante :
`GET /api/v1/meter/read-relay-inputs?host=...&port=4196&unitId=1&profile=stm8-4relay`.
Elle utilise uniquement FC02, adresse 0, quantite 8 bits, et retourne uniquement IN1 a IN4 :
`data: {input_1: 0, input_2: 1, input_3: 0, input_4: 1}`, la cible et l'horodatage.
Les bits sont restitues sans inversion ; le cablage/firmware determine leur
signification physique. Une erreur ou une reponse invalide donne HTTP 502
avec un message explicite, sans etat OFF fictif et sans bloquer FC01/FC05.
La quantite de 8 suit l'exemple de la rubrique 11 de la
[notice du vendeur](https://fr.aliexpress.com/item/1005008904384687.html#nav-description),
qui demande huit bits meme si seuls quatre sont affiches. Les bits 4 a 7 ne
sont pas exposes. La lecture reste a confirmer sur la carte reelle. La lecture des relais
et leurs commandes ne lisent pas les entrees.

Cette API Modbus n'authentifie pas ses appels : la garder sur un reseau prive,
accessible uniquement aux services autorises, jamais exposee publiquement.
La console Cordon GTB authentifie et reserve ces commandes aux administrateurs.
Deployer et redemarrer les deux services pour utiliser les controles.

## 1) Installation

```bash
npm install
```

## 2) Configuration

```bash
copy .env.example .env
```

Variables importantes:
- `MODBUS_HOST`: IP de la passerelle Waveshare (si connue)
- `MODBUS_PORT`: port Modbus TCP (par defaut `4196`)
- `MODBUS_UNIT_ID`: ID esclave (`91` dans ton script Python)
- `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` : connexion PostgreSQL
  pour l'inventaire partage de cordongtb et, si activee, l'insertion de mesures.
  Sans `PGUSER`, les profils et lectures Modbus restent disponibles, mais les
  listes `gateways` sont explicitement indisponibles.
- `MEASUREMENTS_API_KEY` : cle Bearer obligatoire pour l'insertion HTTP de
  mesures (au moins 32 caracteres). Vide par defaut : insertion desactivee.

### Collecte LoRaWAN avec ChirpStack v4

La collecte est **desactivee par defaut**, independante de `MQTT_ENABLED`
(publication Modbus). Elle synchronise les passerelles et tous les capteurs
accessibles dans un tenant ChirpStack via l'API gRPC officielle, puis consomme
les uplinks JSON `application/+/device/+/event/up` de l'integration MQTT
ChirpStack. Pas de REST optionnel ni de trames Protobuf de statistiques
passerelle a configurer dans GTBApi.

1. Installer la migration `012_lorawan.sql` du portail et ses droits dans la
   **meme base PostgreSQL** utilisee par les deux services ; voir le README du
   portail. Aucune migration ni modification du materiel n'est automatique.
2. Dans ChirpStack, creer une cle d'API **limitee au tenant concerne** et
   autorisee a lister passerelles, applications et capteurs. Recuperer l'UUID
   du tenant. La cle reste uniquement dans l'environnement du serveur GTBApi :
   ne pas la mettre dans le navigateur, Git ou un ticket.
3. Renseigner les variables `LORAWAN_*` de `.env.example`, ainsi que `PG*`.
   `LORAWAN_API_SERVER` est l'adresse gRPC `hote:port`, sans `http://`.
   `LORAWAN_API_TLS=true` est le choix normal. Si ChirpStack expose uniquement
   gRPC sans TLS, `false` n'est acceptable que sur une liaison locale ou un
   reseau prive de confiance : la cle traverse alors le reseau en clair.
   Utiliser `mqtts://` et un certificat valide pour un broker distant. Les
   identifiants MQTT se renseignent separement de l'URL.
4. Donner au compte MQTT le droit de lecture des topics applicatifs utiles.
   Restreindre les ACL du broker aux applications du tenant : le filtre MQTT
   couvre tous les IDs visibles par ce compte et GTBApi rejette les messages
   dont le tenant, l'application ou le DevEUI ne correspondent pas au contenu
   et au topic. Utiliser un `LORAWAN_MQTT_CLIENT_ID` stable et unique par
   instance ; deux instances portant le meme ID se deconnectent mutuellement.
5. Activer `LORAWAN_ENABLED=true`, redemarrer GTBApi et le portail, puis
   consulter l'etat dans Supervision et les journaux GTBApi. L'endpoint local
   `GET /api/v1/lorawan/status` expose uniquement l'etat du service, pas les
   identifiants. Comme les autres routes GTBApi, il doit rester sur un reseau
   prive ; le portail requiert une session pour le consulter.

Une erreur de configuration ou d'initialisation LoRaWAN est signalee dans
l'etat et les journaux sans empecher le demarrage de la partie Modbus.
La synchronisation est paginee, limitee a 10000 equipements par type et
transactionnelle. Une erreur laisse l'inventaire precedent intact. Un element
disparu est marque absent, jamais supprime : ses placements et son historique
restent disponibles. L'etat de passerelle est celui rapporte par ChirpStack
lors de la derniere synchronisation, pas une preuve de connectivite instantanee.
La reception et le decodage sont horodates distinctement ; sans heure source,
l'interface indique explicitement l'heure de reception.

Le decodage des payloads est exclusivement assure par les codecs des profils
**ChirpStack**, y compris pour le LDS02 : GTBApi ne decode plus les octets bruts
et n'utilise aucun decodeur local de secours. Les nombres finis et booleens
de premier niveau de `object` sont historises (booleens convertis en 0/1) ;
les textes et objets imbriques ne sont pas interpretes comme des mesures.
Sans mesure exploitable, la trame brute reste archivee avec le statut
`unsupported` et un avertissement dans les journaux. Une mesure invalide
classe toute la trame `invalid`, sans enregistrer de mesures partielles.

Pour le [Dragino LDS02](https://docs.dragino.com/docs/LoRaWAN-End-Node/door-water-leak-contact-sensors/lds02/),
installer le codec JavaScript dans ChirpStack **avant de deployer cette
version**, avec les champs `door_open` (0 fermee, 1 ouverte, ou booleen),
`battery_voltage` (nombre positif ou nul, en V), `door_open_count` (entier
24 bits positif ou nul), `last_open_duration` (meme plage, en minutes) et
`alarm` (0/1 ou booleen). GTBApi valide les champs presents sans inventer
ceux qui manquent. Les profils nommes `LDS02` ou `Dragino-LDS02` conservent
les unites historiques `V` et `min` ; pour un autre nom, indiquer son UUID
dans `LORAWAN_LDS02_PROFILE_IDS` (liste separee par des virgules).
Cette variable ne selectionne plus de decodeur de payload. Pour les autres
capteurs, dont l'AQS01-L, les valeurs numeriques de `object` restent
historisees sans supposer d'unite.

Pour le Dragino **LHT65N-E5**, installer dans le profil ChirpStack le codec
officiel [LHT65N](https://github.com/dragino/dragino-end-node-decoder/blob/289a6be19caf8e584c34dd2ecdf49490e9463908/LHT65N/LHT65N-chirpstack%20decoder.txt)
avant la mise en service. Nommer le profil ChirpStack `LHT65N-E5` ou
`Dragino-LHT65N-E5`. Son objet decode doit exposer `TempC_SHT`, `Hum_SHT` et
`ILL_lx` comme nombres pour que le portail les associe a Temperature,
Humidite et Luminosite. GTBApi archive deja ces valeurs numeriques de `object`
sans decodeur local ni inference d'unite ; deployer le portail mis a jour pour
activer la reconnaissance automatique de ce profil.

Aucune migration SQL n'est necessaire. Verifier une **nouvelle** trame apres
avoir deploye le codec ChirpStack et le portail : les anciennes mesures et les
evenements deja dedupliques ne sont pas recalcules.

Les rediffusions du meme `deduplicationId` ne dupliquent pas les mesures.
L'abonnement demande QoS 1, avec session MQTT persistante, et l'accuse de
reception suit l'ecriture PostgreSQL pour les publications QoS 1. Toutefois
la QoS effective ne peut pas depasser celle du **publieur ChirpStack** : si
celui-ci publie en QoS 0, les trames peuvent etre perdues pendant une panne.
Aucune garantie d'exactement-une-fois ni de rattrapage universel n'est promise.

## 3) Demarrage local

```bash
npm run dev
```

### PM2 en developpement avec Cordon GTB

Depuis le dossier GTBApi :

```powershell
pm2 start ecosystem.dev.config.js
```

Cette configuration lance `gtb-api-dev` en mode `development` sur le port
7001, attendu par la configuration dev de Cordon GTB. PostgreSQL utilise
`localhost:5432`, base `gtb_db_restore`. Ces valeurs priment sur `.env` ;
`PGUSER` et `PGPASSWORD` restent fournis par l'environnement ou `.env`.
La base locale doit deja contenir les tables du projet.
Le polling automatique est desactive (`POLL_INTERVAL_MS=0`), mais les appels
HTTP de lecture et de commande continuent de viser les equipements reels.
Garder cette API sans authentification sur un reseau prive, sans exposition
publique. La configuration de production reste inchangee.

Pour appliquer des modifications :

```powershell
pm2 restart ecosystem.dev.config.js --update-env
```

Verifier que l'API repond avec
`http://localhost:7001/api/v1/meter/profiles`.

## 4) Retrouver l'IP du dispositif

Scanner rapide du reseau (`192.168.1.x` par defaut):

```bash
curl "http://localhost:3000/api/v1/meter/discover"
```

Exemple personnalise:

```bash
curl "http://localhost:3000/api/v1/meter/discover?subnet=192.168.1&from=1&to=254&port=4196&verifyModbus=true"
```

Le resultat renvoie les hotes joignables et, si verification activee, le `serial_number` lu en Modbus.

## 5) Lire les mesures

```bash
curl "http://localhost:3000/api/v1/meter/read?host=192.168.1.50"
```

## 5b) Trouver les Unit ID sur une IP cible

Scanner les adresses esclaves Modbus (1 a 247 par defaut) pour une IP donnee:

```bash
curl "http://localhost:3000/api/v1/meter/discover-unitid?host=192.168.1.20"
```

Limiter la plage et ajuster le timeout:

```bash
curl "http://localhost:3000/api/v1/meter/discover-unitid?host=192.168.1.20&fromUnitId=1&toUnitId=30&timeoutMs=400&probe=both"
```

## 5c) Lire un registre brut avec host + unitId

Pratique pour valider rapidement un compteur (ex: Eastron, unitId=1) sans mapping metier:

```bash
curl "http://localhost:3000/api/v1/meter/read-raw?host=192.168.1.20&unitId=1&type=input&address=0&count=2"
```

Exemple holding register:

```bash
curl "http://localhost:3000/api/v1/meter/read-raw?host=192.168.1.19&unitId=91&type=holding&address=0&count=1"
```

## 5d) Lire via un profil de device (valeurs traduites)

Lister les profils disponibles:

```bash
curl "http://localhost:3000/api/v1/meter/profiles"
```

Chaque profil conserve ses definitions et ajoute `gateways`, avec **une entree
par capteur enregistre** dans `public.gtb_sensors`. Exemple de ce champ pour
`eastron-sdm120ct` :

```json
{
  "gateways": [
    { "host": "10.107.31.4", "port": 4196, "unitId": 10 },
    { "host": "10.107.31.4", "port": 4196, "unitId": 20 },
    { "host": "10.107.31.5", "port": 502, "unitId": 1 }
  ]
}
```

Une meme passerelle peut donc apparaitre plusieurs fois avec des Unit ID
differents. Les profils sans capteur enregistre ont `gateways: []`. Les listes
sont triees par IP, port et Unit ID et relues en base a chaque requete : une
reaffectation, suppression ou modification d'Unit ID enregistree dans cordongtb
est visible au prochain appel. `count` reste le nombre de profils, pas de capteurs.
Il ne s'agit pas d'un scan reseau ni d'une preuve de presence des equipements.
Les objets uniquement declares sur le plan, sans entree dans l'inventaire, ne
sont pas inclus. Seuls les profils connus de cette version de GTBApi sont listes.

Au niveau racine, `gatewaysAvailable: true` et `gatewaysWarning: null` confirment
que l'inventaire a ete lu. Sans configuration, en cas d'erreur de connexion, de
schema ou de droits, la reponse HTTP reste **200** avec toutes les definitions,
mais chaque profil porte **`gateways: null`** et la racine contient
`gatewaysAvailable: false` ainsi qu'un message explicite dans `gatewaysWarning`.
Ne pas interpreter `null` comme une liste vide. Les lectures Modbus ne dependent
pas de PostgreSQL. Plus de 1000 capteurs correspondants provoquent aussi ce mode
degrade, sans liste partielle. Les details internes des erreurs ne sont pas exposes.

Configurer le fichier `.env` **du service GTBApi**, independamment de celui de
cordongtb, avec la meme base d'inventaire :

```dotenv
PGHOST=10.62.20.49
PGPORT=5432
PGDATABASE=gtb_db
PGUSER=gtb_api_user
PGPASSWORD=
```

Renseigner le mot de passe hors du depot, puis redemarrer GTBApi. Aucun schema
ni migration supplementaire n'est cree ; la table de la migration 009 de
cordongtb doit deja exister. Le compte PostgreSQL peut etre un role dedie en
lecture seule ; seuls CONNECT a la base, USAGE sur le schema et SELECT sur
`public.gtb_sensors` sont necessaires. Les requetes du pool sont en lecture
seule, avec delais limites et fermeture du pool a l'arret du service.
Ne pas exposer publiquement cet endpoint interne, qui contient les adresses des
equipements enregistres.

Lire un Eastron SDM120CT avec decoding metier:

```bash
curl "http://localhost:3000/api/v1/meter/read-profile?host=192.168.1.20&profile=eastron-sdm120ct&unitId=1"
```

Lire un POLIER MM80LMZMOD:

```bash
curl "http://localhost:3000/api/v1/meter/read-profile?host=192.168.1.19&profile=polier-mm80lmzmod&unitId=91"
```

Lire un débitmètre TUF-2000M:

```bash
curl "http://localhost:3000/api/v1/meter/read-profile?host=192.168.1.20&profile=tuf-2000m&unitId=1"
```

Le profil utilise les registres Holding (fonction Modbus 03). Les numéros de registre du manuel sont convertis en adresses Modbus commençant à zéro. La liaison série RTU du TUF est à configurer par défaut en `9600, 8N1` (parité None), avec le même débit, la même parité et le même nombre de bits d'arrêt sur la passerelle RS485. Le profil suppose l'adresse esclave `1`; remplacer `unitId` par l'adresse réelle si nécessaire. Les valeurs REAL4 et les adresses devront être vérifiées par lecture brute lors de la mise en service.

### CORRIGO ETD2 / CAD O INTEGRAL : supervision en lecture seule

Profil `corrigo-etd2`, selon **NT-50897200-CAD-O-INTEGRAL-ETD2-FR-260325**,
pages 84, 90 a 92. L'ETD2 est l'afficheur ; la cible est le regulateur CORRIGO.
Exemple de raccordement : CAD O INTEGRAL EL 45 VLD, Waveshare
`10.107.31.4:4196`, Unit ID `100` (defaut du profil, remplacable dans la requete).
Le port TCP et les parametres serie restent ceux du site : activer Modbus RTU
sur le port RS485 P1 du CORRIGO et faire correspondre vitesse, parite et bits
d'arret avec le Waveshare. Ne pas modifier automatiquement cette configuration.

```bash
curl "http://localhost:7001/api/v1/meter/read-profile?host=10.107.31.4&port=4196&unitId=100&profile=corrigo-etd2"
```

Le profil ne fait **aucune ecriture** : FC04 pour les Input Registers, FC02
pour les Input Status et FC03 pour lire les commandes configurees. Pas de
marche/arret, consigne modifiee, changement d'adresse ou acquittement d'alarme.
Les numeros de points de la table sont interpretes selon la convention
**base 1 : point N -> adresse PDU N-1**. La notice simplifiee ne fournit pas
de capture de trame confirmant ce decalage : comparer d'abord les temperatures
et alarmes a l'ETD2 sur site, sans bascule automatique d'adresse ou de fonction.

| Valeur JSON | Point notice | Fonction / adresse PDU | Conversion |
|---|---:|---|---|
| `supply_air_temperature_c` | 7 | FC04 / 6 | int16 / 10, degres C |
| `extract_air_temperature_c` | 9 | FC04 / 8 | int16 / 10, degres C |
| `outdoor_air_temperature_c` | 1 | FC04 / 0 | int16 / 10, degres C |
| `water_coil_temperature_c` | 19 | FC04 / 18 | int16 / 10, degres C |
| `supply_air_flow_m3_h` | 15 | FC04 / 14 | uint16, m3/h |
| `extract_air_flow_m3_h` | 16 | FC04 / 15 | uint16, m3/h |
| `supply_duct_pressure_pa` | 13 | FC04 / 12 | uint16 / 10, Pa |
| `extract_duct_pressure_pa` | 14 | FC04 / 13 | uint16 / 10, Pa |
| `heating_valve_signal_v` | 119 | FC04 / 118 | uint16 / 10, V |
| `exchanger_signal_v` | 120 / 30120 | FC04 / 119 | uint16 / 10, V, plage 0..10 |
| `exchanger_efficiency_percent` | 2 / 30002 | FC04 / 1 | uint16 / 10, %, plage 0..100 |
| `cooling_valve_signal_v` | 121 | FC04 / 120 | uint16 / 10, V |
| `alarm_any` | 184 | FC02 / 183 | 0 normal, 1 alarme |
| `alarm_filter` | 38 | FC02 / 37 | idem |
| `alarm_supply_fan` | 33 | FC02 / 32 | idem |
| `alarm_extract_fan` | 34 | FC02 / 33 | idem |
| `alarm_fire` | 42 | FC02 / 41 | idem |
| `alarm_heat_exchanger` | 61 | FC02 / 60 | idem |
| `alarm_frost` | 57 | FC02 / 56 | idem |
| `alarm_electric_heater_overheat` | 55 | FC02 / 54 | idem |
| `high_speed_override` | 8 | FC02 / 7 | 0 inactif, 1 actif |
| `boost_override` | 14 | FC02 / 13 | idem |
| `heat_exchanger_running` | 28 | FC02 / 27 | 0 arret, 1 marche |
| `cav_command` | 611 | FC03 / 610 | 0 arret, 1 PV, 2 GV, 3 auto horaire, 4 boost |
| `vav_command` | 516 | FC03 / 515 | 0 arret, 1 manuel, 2 signal externe, 3 boost, 4 auto horaire, 5 GV |
| `cop_command` | 883 | FC03 / 882 | 0 arret, 1 PV, 2 GV, 3 auto horaire |

**Mode CAV/VAV/COP inconnu : pas de determination automatique.** Le debit
direct de soufflage est documente en CAV/VAV/COP extraction ; celui
d'extraction en CAV/VAV/COP soufflage. Les pressions de gaine ne sont pertinentes
que dans les modes COP correspondants. Les commandes CAV/VAV/COP lues ne sont
ni une detection du mode actif, ni une preuve de fonctionnement des ventilateurs.
Une sonde/option absente peut renvoyer une valeur non pertinente : comparer
avec l'installation reelle. Les sorties de vannes sont des signaux de commande,
pas un retour physique de position.

**Commande de l'echangeur Y2** : `VentActual.Cor_ExchCV1` est documente
au point 120 dans la [liste Regin Corrigo 3.0, p.18 (facteur 10 p.4)](https://www.regincontrols.com/globalassets/pimmediafiles/documents/corrigo_e_ventilation_variables_for_exoline_and_modbus_3.0_manu_en.pdf)
et a 30120 dans la [liste Regin Corrigo 3.6, p.20 (facteur 10 p.8)](https://www.regincontrols.com/globalassets/pimmediafiles/documents/corrigo_ventilation_variables_for_exoline_modbus_and_bacnet_3.6_manu_en.pdf).
La notice VIM decrit le CORRIGO E28-3 Ports V3 (p.109) et la commande Y2
de la roue a vitesse variable (p.48/62), mais l'omet de sa table simplifiee.
Le profil conserve sa convention existante point N -> PDU N-1 : FC04,
adresse 119, un mot, brut 0..100 -> 0..10 V. Une valeur hors plage ou
un registre non supporte fait echouer explicitement le releve, sans repli
sur les vannes Y1/Y3 ni valeur zero fictive. Comparer la lecture a l'ETD2
apres deploiement ; aucune lecture du materiel reel n'a valide cette extension.
Le portail calcule le **pourcentage de commande** par `volts * 10` pour
l'affichage uniquement. Ce n'est ni un rendement thermique, ni un retour
mesure de vitesse de rotation, ni une puissance ou consommation electrique.
L'historique archive `exchanger_signal_v` en V, sans dupliquer le pourcentage
de commande. Aucune nouvelle migration, ecriture ou activation BACnet.

**Rendement thermique calcule** : `VentActual.Cor_Efficiency` figure dans la
liste Regin 3.6 p.13 (30002, facteur 10 p.8) et la liste 3.0 p.12 (point 2).
FC04/PDU1 lit un mot : brut 753 -> 75,3 %. Ce n'est pas une estimation
faite par GTBApi et ce n'est pas le pourcentage de commande Y2.
Une valeur hors 0..100 %, une reponse invalide ou un registre non supporte
fait echouer explicitement le releve. Aucun remplacement par zero ni calcul
approximatif de repli. Comparer cette lecture au regulateur sur site.

Le [manuel fonctionnel Regin 3.6, p.40](https://www.regincontrols.com/globalassets/pimmediafiles/documents/corrigo_ventilation_3.6_manu_en.pdf)
documente le calcul pour une commande echangeur > 5 % (Y2 > 0,5 V) et une
temperature exterieure < 10 degres C. Hors de ces conditions, un zero
reporte peut signifier un calcul inactif, pas un echangeur defaillant.
Le calcul depend des sondes et de la configuration (temperature de rejet
ou sonde de rendement apres echangeur/avant batterie). Leur presence et
position ne sont pas confirmees automatiquement par une valeur numerique.

Le portail affiche le rendement avec ces limites et distingue un zero
reporte dans les conditions actives de **Calcul inactif**. L'historique
archive la valeur reportee en %, y compris les zeros, sans transformer ni
reconstituer les anciens releves. Une courbe ou une moyenne peut donc
inclure des zeros hors conditions : consulter aussi air neuf et Y2.

Aucun debit n'est calcule depuis le point pression 32 : la table le duplique
pour soufflage/extraction et son interpretation doit etre confirmee avant usage.
La page 79 indique K=172 pour une taille 45 VL et K=186 pour 45 VT ; ne pas
appliquer l'un de ces coefficients sans confirmer le ventilateur et le mode.
Les heures de fonctionnement sont egalement exclues : le format/largeur ne sont
pas precises dans cette table. La synthese d'alarme peut couvrir d'autres
defauts (sondes, etc.) non detailles par les sept indicateurs du profil.

Une erreur de communication, un point non supporte ou une reponse invalide
fait echouer toute la lecture, sans remplacer un defaut par 0 ni retourner
des mesures partielles. Les tests simulent les echanges Modbus ; la validation
physique reste a faire lors de la mise en service. Aucune migration SQL.
Le profil est automatiquement propose par `/profiles` ; mettre aussi a jour
le portail pour les libelles, unites, alarmes et avertissements de mode.

### Capteur d'ambiance TS85-B : temperature, humidite et CO2

```bash
curl "http://localhost:3000/api/v1/meter/read-profile?host=192.168.1.20&port=4196&profile=ts85-b&unitId=1"
```

Profil `ts85-b`, selon le manuel **TS85-B**, sections 3, 6 et 8 :

| Valeur JSON | Adresse Holding (zero-based) | Format | Unite |
|---|---|---|---|
| `temperature_c` | `0x0000` | entier signe 16 bits, complement a deux, divise par 10 | degres Celsius |
| `humidity_percent` | `0x0001` | entier non signe 16 bits, divise par 10 | % RH |
| `co2_ppm` | `0x0002` | entier non signe 16 bits | ppm |

Les trois valeurs sont lues par FC03, un registre chacune, octet fort en premier.
Exemple du manuel : `0x0111`, `0x0237`, `0x01A7` donnent `27.3`, `56.7`, `423`.
La temperature `0xFF9B` donne `-10.1`, pas une valeur positive.
Reglages usine : adresse esclave `1`, liaison serie **9600 bauds, 8N1**.
La passerelle RS485/Ethernet doit utiliser les memes reglages serie.
Le port TCP est celui de la passerelle, pas un reglage du profil.

Le profil est en lecture seule et n'active pas **Changer ID**. Aucune commande
FC06 de configuration ou de broadcast du manuel n'est envoyee.
Apres deploiement de GTBApi, le profil apparait automatiquement dans la liste des
profils de cordongtb ; deployer aussi cordongtb pour les libelles et unites.
La lecture ne cree pas de collecte historique automatique.

## 5e) Adresse Eastron SDM120CT : lecture et changement

Le profil `eastron-sdm120ct` expose `device_address`, lu par FC03 dans le
registre Holding 40021 (adresse zero-based `0x0014`, deux mots float32 BE).
La liste des profils expose `canChangeUnitId: true` uniquement pour ce profil.

`POST /api/v1/meter/change-unitid` accepte ce corps JSON :

```json
{
  "host": "10.107.31.4",
  "port": 4196,
  "profile": "eastron-sdm120ct",
  "unitId": 1,
  "newUnitId": 7,
  "setupConfirmed": true
}
```

Les deux adresses doivent etre distinctes et comprises entre 1 et 247.
Le manuel SDM120-Modbus fourni demande un appui de 3 secondes pour entrer en
mode SET avant programmation par RS485. FC10 dans le tableau est hexadecimal :
`0x10` = FC16, ecriture de plusieurs registres ; ce n'est pas une commande
d'activation du mode SET.

Suspendre les collecteurs et autres interrogations du bus avant l'operation.
S'assurer qu'un seul compteur utilise l'ancienne adresse, et que la nouvelle est
libre. L'API relit l'ancienne adresse, sonde la nouvelle par FC03 et FC04,
refuse une reponse ou exception Modbus, puis ecrit le float32 par FC16 et relit
40021 a la nouvelle adresse. Une absence de reponse ne garantit pas qu'un
equipement eteint ou non joignable n'utilise pas deja cette adresse.
Un seul changement est autorise a la fois par passerelle dans ce processus.

La reponse contient `previousUnitId`, `unitId` et `verified: true` uniquement
apres verification. Aucun nouvel essai d'ecriture automatique n'est effectue.
En cas d'echec apres tentative d'ecriture, l'adresse peut avoir change :
rechercher les deux adresses avant de recommencer. L'API ne modifie aucun
inventaire ni configuration de collecteur.

Cette API interne ne doit pas etre exposee directement a Internet. La console
Cordon GTB fournit le point d'entree authentifie et limite au sous-reseau GTB.

Reference : [manuel SDM120-Modbus, pages 7 et 10-11](https://xn--stromzhler-v5a.eu/media/7e/64/b6/1696582669/sdm120modbus_manual.pdf).
La compatibilite doit etre confirmee a la mise en service sur le modele et
firmware reels ; ne pas utiliser cette operation pour un autre profil.

Validation sans materiel : `node --test test\modbus-unitid.test.js`.

## 5f) Inserer les mesures depuis n8n

`POST /api/v1/meter/measurements` insere **une ligne par appel** dans la table
existante `public.mesures_rs485`. Il remplace le noeud PostgreSQL d'insertion,
pas les lectures Modbus. Aucune table ni migration n'est creee automatiquement.
La route ne lit pas le capteur et ne modifie ni son Unit ID ni son inventaire.

### Activer et proteger l'insertion

Dans le `.env` du service GTBApi, conserver les memes variables `PG*` que pour
l'inventaire et ajouter `MEASUREMENTS_API_KEY`. Generer localement une cle
aleatoire, puis la conserver hors du depot et des exports de workflows :

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Copier cette valeur dans `MEASUREMENTS_API_KEY=...`, puis redemarrer GTBApi.
La cle doit contenir de 32 a 512 caracteres de jeton Bearer (par exemple les
64 caracteres hexadecimaux generes ci-dessus). Une cle non vide invalide empeche
le demarrage. L'en-tete `Authorization` est masque dans les journaux HTTP.
Ne jamais placer la cle dans l'URL ou le corps JSON.

Sans cle, la route renvoie **503**, tandis que les profils et lectures continuent
de fonctionner. Avec une cle configuree, une requete sans
`Authorization: Bearer <cle>` valide renvoie **401**, avant toute analyse du JSON
ou requete PostgreSQL.

Un **pool d'ecriture distinct** utilise les memes variables `PG*` ; le pool de
lecture de l'inventaire reste force en lecture seule. Les deux pools sont limites
et fermes a l'arret. Pour ce nouveau pool, le role `PGUSER` doit avoir CONNECT,
USAGE sur `public` et INSERT sur la table. Si ces deux premiers droits existent
deja, la commande supplementaire est, **a faire executer manuellement par
l'administrateur**, en adaptant le role si necessaire :

```sql
GRANT INSERT ON TABLE public.mesures_rs485 TO gtb_api_user;
```

Aucun droit SELECT supplementaire n'est requis pour inserer : la route ne fait
pas de `RETURNING`. Conserver SELECT sur `public.gtb_sensors` pour les listes de
passerelles. Pour conserver le compte web cordongtb en lecture seule sur
l'historique, preferer un role collecteur distinct dans le `PGUSER` de GTBApi,
sans modifier le `PGUSER` de cordongtb.

**Ne pas exposer directement ce service a Internet.** Utiliser HTTPS via un proxy
ou un tunnel chiffre pour proteger la cle en transit ; HTTP simple ne chiffre
ni la cle ni les mesures. Les autres routes Modbus conservent leur protection
reseau actuelle, cette cle ne les protege pas.

### Contrat JSON

URL de l'installation : `http://{{ip}}:7001/api/v1/meter/measurements`.
En-tetes : `Content-Type: application/json` et `Authorization: Bearer <cle>`.
Exemple documentaire (adresse reservee, pas un equipement reel) :

```json
{
  "time": "2026-10-05T14:00:00.123456+02:00",
  "capteur_id": 1,
  "valeur": 27.3,
  "site": "CORDON_SMB",
  "waveshare_ip": "192.0.2.10",
  "mesure": "temperature",
  "unite": "degC"
}
```

Les **sept champs sont obligatoires**, sans champs inconnus ni tableaux :

| Champ | Validation |
| --- | --- |
| `time` | ISO 8601 avec `Z` ou decalage horaire ; horodatage source transmis sans conversion JavaScript, precision PostgreSQL a la microseconde |
| `capteur_id` | Nombre entier positif, maximum 2147483647 ; pas une chaine numerique |
| `valeur` | Nombre fini, accepte zero, negatifs et decimales ; pas une chaine numerique |
| `site`, `mesure` | Texte non vide, espaces peripheriques retires, maximum 200 caracteres |
| `waveshare_ip` | Adresse IPv4 seule, sans masque ni nom DNS |
| `unite` | Texte, peut etre vide, espaces peripheriques retires, maximum 200 caracteres |

Le corps est limite a **16 Kio**, JSON non compresse. `capteur_id` est un
identifiant historique, pas necessairement un Unit ID : des valeurs superieures
a 247 restent valides. Pour votre workflow, il reprend explicitement `unit_id`.
Il n'y a ni recherche de profil ni substitution silencieuse de metadonnees.

Succes : **201 Created**, uniquement apres confirmation d'une ligne inseree :

```json
{ "inserted": 1 }
```

Erreurs : **400** (JSON, champs ou contraintes invalides), **401** (authentification),
**409** (eventuelle contrainte d'unicite en base), **413** (taille), **415** (type ou
encodage), **503** (fonction desactivee, configuration, droits ou connexion).
Les erreurs PostgreSQL sont journalisees par code sans exposer leur contenu.
Les echecs d'ecriture comportent `outcome: "not_inserted"` si PostgreSQL a refuse
la ligne, ou **`outcome: "unknown"`** si l'insertion n'est pas confirmee.

**Chaque appel insere, meme si la mesure existe deja.** Aucun retry automatique,
aucune deduplication ni cle d'idempotence. Si la reponse est perdue ou si
`outcome` vaut `unknown`, verifier l'historique avant de renvoyer : une ligne peut
deja etre presente. Des retries n8n peuvent donc creer des doublons, qui
participent ensuite aux agregations de l'historique.

### Remplacer le noeud PostgreSQL n8n

Ajouter un noeud **HTTP Request**, execute pour chaque item :

1. Methode **POST**, URL ci-dessus, avec l'IP reelle du service.
2. Authentication **Generic Credential Type > Header Auth** : nom
   `Authorization`, valeur `Bearer <votre cle>`. Stocker ceci dans les credentials
   n8n, pas dans un en-tete ecrit en clair dans le workflow.
3. **Send Body**, type **JSON**, **Using JSON** ; passer le champ entier en mode
   **Expression** et coller :

```javascript
={{ ({
  time: $json.timestamp,
  capteur_id: $json.unit_id,
  valeur: $json.value,
  site: "CORDON_SMB",
  waveshare_ip: $json.host,
  mesure: $json.metric,
  unite: $json.unit
}) }}
```

Cette expression conserve les types numeriques de `unit_id` et `value`, sans
conversion automatique de chaines, et reproduit les sept colonnes du noeud
PostgreSQL fourni. Le noeud HTTP renvoie `{ "inserted": 1 }` et non la ligne SQL.
Desactiver **Retry On Fail** si vous ne souhaitez pas de doublons automatiques.
Ne pas activer **Never Error** : les echecs doivent rester visibles dans n8n.

Validation locale sans base distante : `node --test test\measurements.test.js`.

## 6) PM2

```bash
npm run pm2:start
npm run pm2:logs
```

Stop:

```bash
npm run pm2:stop
```

## Endpoints

- `GET /health`
- `GET /api/v1/meter/discover`
- `GET /api/v1/meter/discover-unitid`
- `GET /api/v1/meter/read`
- `GET /api/v1/meter/read-raw`
- `GET /api/v1/meter/profiles`
- `GET /api/v1/meter/read-profile`
- `POST /api/v1/meter/change-unitid` (Eastron SDM120CT, mode SET confirme)
- `POST /api/v1/meter/measurements` (insertion historique, cle Bearer obligatoire)

Option de publication MQTT/GELF a la demande:
- `GET /api/v1/meter/read?host=...&publish=true`

Publication periodique (background):
- definir `POLL_INTERVAL_MS` (>0) et `MODBUS_HOST` dans `.env`
