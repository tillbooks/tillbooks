/**
 * P00 (D229) §6, THE SHOP MODULE'S WORDS. Every answer of a `shop_*` verb carries the words a screen will show
 * (phase 2 builds the screens), as a message key under `shop.*` and its en and de-CH text. de-CH says "du",
 * spells real umlauts and writes ss, never the sharp s. Plain text only (§3b T8): the module "connects to
 * Shopify"; it is never called official, a partner or certified.
 *
 * The `shop.help.*` entries are the module's help text until the Studio phase gives it a help screen: the two
 * residuals of the host port (any program of this user can read the Keychain item; the staged-upload target is
 * checked by its name, not by where the name resolves) are named there in plain words, as the N1 critic asked.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';

export interface ShopWords {
  readonly en: string;
  readonly 'de-CH': string;
}

export const SHOP_MESSAGES = {
  // --- refusals -------------------------------------------------------------------------------------------
  'shop.error.module_disabled': {
    en: 'The shop module is switched off. Switch it on with the setting shop.enabled.',
    'de-CH': 'Das Shop-Modul ist ausgeschaltet. Schalte es mit der Einstellung shop.enabled ein.',
  },
  'shop.error.push_not_allowed': {
    en: 'Pushes to the shop are switched off. A person switches them on with the setting shop.push.allowed.',
    'de-CH': 'Übertragungen in den Shop sind ausgeschaltet. Eine Person schaltet sie mit der Einstellung shop.push.allowed ein.',
  },
  'shop.error.transport_missing': {
    en: 'This computer has no connection to the shop: TILL runs here without a secret store for the shop credentials.',
    'de-CH': 'Dieser Computer hat keine Verbindung zum Shop: TILL läuft hier ohne Schlüsselbund für die Shop-Zugangsdaten.',
  },
  'shop.error.human_only': {
    en: 'Only a person does this. An agent may read and preview; the credentials and the push are a person’s.',
    'de-CH': 'Das macht nur eine Person. Ein Agent darf lesen und eine Vorschau zeigen; Zugangsdaten und Übertragung sind Sache einer Person.',
  },
  'shop.error.invalid_input': {
    en: 'An input is missing or has the wrong form.',
    'de-CH': 'Eine Angabe fehlt oder hat die falsche Form.',
  },
  'shop.error.not_found': {
    en: 'There is no such item in these books.',
    'de-CH': 'Diesen Artikel gibt es in dieser Buchhaltung nicht.',
  },
  'shop.error.channel_unknown': {
    en: 'There is no such shop channel in these books.',
    'de-CH': 'Diesen Shop-Kanal gibt es in dieser Buchhaltung nicht.',
  },
  'shop.error.channel_exists': {
    en: 'A shop channel is already connected. Disconnect it before you connect another one.',
    'de-CH': 'Es ist schon ein Shop-Kanal verbunden. Trenne ihn, bevor du einen anderen verbindest.',
  },
  'shop.error.channel_not_connected': {
    en: 'The shop channel is not connected.',
    'de-CH': 'Der Shop-Kanal ist nicht verbunden.',
  },
  'shop.error.channel_needs_attention': {
    en: 'The shop channel needs a look before anything is sent to the shop again.',
    'de-CH': 'Der Shop-Kanal braucht einen Blick, bevor wieder etwas an den Shop geht.',
  },
  'shop.error.store_domain_invalid': {
    en: 'The store address must have the form <name>.myshopify.com.',
    'de-CH': 'Die Shop-Adresse muss die Form <name>.myshopify.com haben.',
  },
  'shop.error.store_mismatch': {
    en: 'The stored credentials belong to another store than the one named.',
    'de-CH': 'Die gespeicherten Zugangsdaten gehören zu einem anderen Shop als dem genannten.',
  },
  'shop.error.shopify_unauthorized': {
    en: 'Shopify refused the credentials. Check the client id and secret of your app in Shopify’s Dev Dashboard.',
    'de-CH': 'Shopify hat die Zugangsdaten abgelehnt. Prüfe Client-ID und Secret deiner App im Dev Dashboard von Shopify.',
  },
  'shop.error.shop_not_permitted': {
    en: 'Shopify does not let this app work with this store (another organisation’s store, or a scope is missing).',
    'de-CH': 'Shopify lässt diese App nicht mit diesem Shop arbeiten (Shop einer anderen Organisation, oder eine Berechtigung fehlt).',
  },
  'shop.error.secret_store_unavailable': {
    en: 'The secret store of this computer could not be reached.',
    'de-CH': 'Der Schlüsselbund dieses Computers war nicht erreichbar.',
  },
  'shop.error.secret_store_failed': {
    en: 'The secret store did not keep the credentials.',
    'de-CH': 'Der Schlüsselbund hat die Zugangsdaten nicht behalten.',
  },
  'shop.error.credential_expired': {
    en: 'The access to the store expired and could not be renewed. Check your app in Shopify’s Dev Dashboard, then connect again.',
    'de-CH': 'Der Zugang zum Shop ist abgelaufen und liess sich nicht erneuern. Prüfe deine App im Dev Dashboard von Shopify und verbinde dann neu.',
  },
  'shop.error.no_credential': {
    en: 'The secret store holds no credentials for this channel any more. Connect it again.',
    'de-CH': 'Der Schlüsselbund hat keine Zugangsdaten mehr für diesen Kanal. Verbinde ihn neu.',
  },
  'shop.error.store_currency_not_workspace': {
    en: 'The store sells in another currency than these books keep.',
    'de-CH': 'Der Shop verkauft in einer anderen Währung als diese Buchhaltung führt.',
  },
  'shop.error.prices_not_gross': {
    en: 'The store does not show prices including VAT. Switch it to prices including taxes in Shopify, or set shop.push.net_store to push_net.',
    'de-CH': 'Der Shop zeigt keine Preise inklusive MWST. Stelle ihn in Shopify auf Preise inklusive Steuern um, oder setze shop.push.net_store auf push_net.',
  },
  'shop.error.paste_needed': {
    en: 'Open the paste link and paste the client id and secret of your app there, then call this again with the link’s token.',
    'de-CH': 'Öffne den Einfüge-Link und füge dort Client-ID und Secret deiner App ein, dann rufe dies mit dem Token des Links erneut auf.',
  },
  'shop.error.paste_link_unknown': {
    en: 'No paste link of these books has this token.',
    'de-CH': 'Kein Einfüge-Link dieser Buchhaltung hat dieses Token.',
  },
  'shop.error.paste_link_used': {
    en: 'This paste link was used or closed. Ask for a new one.',
    'de-CH': 'Dieser Einfüge-Link wurde benutzt oder geschlossen. Verlange einen neuen.',
  },
  'shop.error.paste_link_expired': {
    en: 'This paste link expired. Ask for a new one.',
    'de-CH': 'Dieser Einfüge-Link ist abgelaufen. Verlange einen neuen.',
  },
  'shop.error.paste_pending': {
    en: 'Nothing was pasted through this link yet.',
    'de-CH': 'Über diesen Link wurde noch nichts eingefügt.',
  },
  'shop.error.category_unknown': {
    en: 'That is not a category of Shopify’s product taxonomy. Look it up with shop_taxonomy_search.',
    'de-CH': 'Das ist keine Kategorie der Produkt-Taxonomie von Shopify. Suche sie mit shop_taxonomy_search.',
  },
  'shop.error.file_not_on_item': {
    en: 'The file is not linked to this item. Link it to the item first.',
    'de-CH': 'Die Datei ist nicht mit diesem Artikel verknüpft. Verknüpfe sie zuerst mit dem Artikel.',
  },
  'shop.error.not_an_image': {
    en: 'A gallery file must be an image.',
    'de-CH': 'Eine Galerie-Datei muss ein Bild sein.',
  },
  'shop.error.not_a_video': {
    en: 'A video file must be a video.',
    'de-CH': 'Eine Video-Datei muss ein Video sein.',
  },
  'shop.error.not_a_model': {
    en: 'A 3D file must be a glTF binary (.glb) or a USDZ model.',
    'de-CH': 'Eine 3D-Datei muss ein glTF-Binärmodell (.glb) oder ein USDZ-Modell sein.',
  },
  'shop.error.media_too_large': {
    en: 'The file is larger than Shopify takes for this kind of media.',
    'de-CH': 'Die Datei ist grösser, als Shopify für diese Art von Medien annimmt.',
  },
  'shop.error.language_not_in_shop': {
    en: 'This language is not one of the shop’s languages (setting shop.languages).',
    'de-CH': 'Diese Sprache gehört nicht zu den Sprachen des Shops (Einstellung shop.languages).',
  },
  'shop.error.handle_taken': {
    en: 'Another item or collection already uses this handle.',
    'de-CH': 'Ein anderer Artikel oder eine andere Sammlung braucht diesen Handle schon.',
  },
  'shop.error.saved_view_not_found': {
    en: 'There is no saved view on items with this id.',
    'de-CH': 'Es gibt keine gespeicherte Ansicht auf Artikel mit dieser ID.',
  },
  'shop.error.collection_unknown': {
    en: 'There is no such shop collection in these books.',
    'de-CH': 'Diese Shop-Sammlung gibt es in dieser Buchhaltung nicht.',
  },
  'shop.error.collection_is_module_owned': {
    en: 'This is one of the module’s VAT collections; the push keeps it.',
    'de-CH': 'Das ist eine der MWST-Sammlungen des Moduls; die Übertragung pflegt sie selbst.',
  },
  'shop.error.store_price_mode_changed': {
    en: 'The store switched between prices including VAT and net prices since the preview. Nothing was sent; look at a new preview.',
    'de-CH': 'Der Shop hat seit der Vorschau zwischen Preisen inklusive MWST und Nettopreisen gewechselt. Nichts wurde gesendet; sieh dir eine neue Vorschau an.',
  },
  'shop.error.store_currency_changed': {
    en: 'The store now sells in another currency than when it was connected. Nothing was sent; disconnect the channel and connect it again.',
    'de-CH': 'Der Shop verkauft jetzt in einer anderen Währung als beim Verbinden. Nichts wurde gesendet; trenne den Kanal und verbinde ihn neu.',
  },
  'shop.error.preview_stale': {
    en: 'The catalog or the shop changed since the preview. Look at a new preview, then push with its digest.',
    'de-CH': 'Katalog oder Shop haben sich seit der Vorschau geändert. Sieh dir eine neue Vorschau an und übertrage dann mit deren Prüfsumme.',
  },
  'shop.error.push_running': {
    en: 'A push to this channel is running. Wait until it ends.',
    'de-CH': 'Eine Übertragung an diesen Kanal läuft. Warte, bis sie fertig ist.',
  },
  'shop.error.reason_required': {
    en: 'Say why you push: a push carries a reason, kept with the push.',
    'de-CH': 'Sag, warum du überträgst: eine Übertragung trägt einen Grund, der mit ihr gespeichert wird.',
  },
  'shop.error.shopify_unreachable': {
    en: 'The store could not be reached.',
    'de-CH': 'Der Shop war nicht erreichbar.',
  },
  'shop.error.shopify_answer_invalid': {
    en: 'The store answered in a form TILL does not read.',
    'de-CH': 'Der Shop hat in einer Form geantwortet, die TILL nicht liest.',
  },
  'shop.error.rate_limited': {
    en: 'An agent may make TILL ask Shopify only so often per hour (the setting named in the answer). Try again later, reuse an earlier answer, or ask a person.',
    'de-CH': 'Ein Agent darf TILL nur begrenzt oft pro Stunde bei Shopify nachfragen lassen (die Einstellung steht in der Antwort). Versuch es später, nutze eine frühere Antwort oder frag eine Person.',
  },
  'shop.error.shopify_throttled': {
    en: 'Shopify asked TILL to slow down. The items done so far are in the shop; push again later to go on.',
    'de-CH': 'Shopify hat TILL gebeten, langsamer zu machen. Die bisherigen Artikel sind im Shop; übertrage später erneut, um weiterzumachen.',
  },
  'shop.error.api_version_fell_forward': {
    en: 'The store answered with a newer Admin API version than this TILL was tested with. Pushes stop until TILL is updated.',
    'de-CH': 'Der Shop hat mit einer neueren Admin-API-Version geantwortet, als diese TILL-Version getestet ist. Übertragungen ruhen, bis TILL aktualisiert ist.',
  },
  'shop.error.api_version_missing': {
    en: 'The store answered without naming its Admin API version, so TILL cannot tell what served the call. Pushes stop until a person looks at the connection.',
    'de-CH': 'Der Shop hat geantwortet, ohne seine Admin-API-Version zu nennen, darum weiss TILL nicht, was den Aufruf beantwortet hat. Übertragungen ruhen, bis eine Person die Verbindung prüft.',
  },
  // --- per-item outcomes of a push -------------------------------------------------------------------------
  'shop.item.changed_in_shop': {
    en: 'This product was changed in the shop since the last push. Name it in overwrite to replace it.',
    'de-CH': 'Dieses Produkt wurde seit der letzten Übertragung im Shop geändert. Nenne es in overwrite, um es zu ersetzen.',
  },
  'shop.item.product_read_incomplete': {
    en: 'TILL could not read the product in full, so it sends nothing (a partial list would delete variants or images in the shop).',
    'de-CH': 'TILL konnte das Produkt nicht vollständig lesen und sendet darum nichts (eine unvollständige Liste würde Varianten oder Bilder im Shop löschen).',
  },
  'shop.item.price_unavailable': {
    en: 'TILL found no price with VAT for this item on the push day (the VAT code or the price is missing).',
    'de-CH': 'TILL hat für diesen Artikel am Übertragungstag keinen Preis mit MWST gefunden (MWST-Code oder Preis fehlt).',
  },
  'shop.item.price_list_missing': {
    en: 'The price list named in shop.price.source no longer exists, so nothing is priced from it. Name another list or the base price.',
    'de-CH': 'Die Preisliste aus shop.price.source gibt es nicht mehr, darum wird nichts danach bepreist. Nenne eine andere Liste oder den Grundpreis.',
  },
  'shop.item.currency_mismatch': {
    en: 'This price is in another currency than the store sells in, so it is not sent.',
    'de-CH': 'Dieser Preis ist in einer anderen Währung, als der Shop verkauft, darum wird er nicht gesendet.',
  },
  'shop.item.handle_taken_in_store': {
    en: 'The shop already has a product with this handle that TILL did not make. TILL does not write over it; give the item its own handle.',
    'de-CH': 'Der Shop hat schon ein Produkt mit diesem Handle, das nicht von TILL stammt. TILL überschreibt es nicht; gib dem Artikel einen eigenen Handle.',
  },
  'shop.item.handle_taken_by_item': {
    en: 'Another item of these books uses this handle. Give one of them its own handle.',
    'de-CH': 'Ein anderer Artikel dieser Buchhaltung braucht diesen Handle. Gib einem der beiden einen eigenen Handle.',
  },
  'shop.item.adopted': {
    en: 'TILL made this product in an earlier push that did not keep its id; this push updates it instead of making a second one.',
    'de-CH': 'TILL hat dieses Produkt in einer früheren Übertragung angelegt, die seine ID nicht behalten hat; diese Übertragung aktualisiert es, statt ein zweites anzulegen.',
  },
  'shop.item.store_extras_kept': {
    en: 'The product has variants or files that were added in the shop; the push keeps them (shop.push.remote_extras = keep).',
    'de-CH': 'Das Produkt hat Varianten oder Dateien, die im Shop dazukamen; die Übertragung behält sie (shop.push.remote_extras = keep).',
  },
  'shop.item.store_extras_removed': {
    en: 'The push DELETES these variants and files in the shop: they were added there, not in TILL (shop.push.remote_extras = remove).',
    'de-CH': 'Die Übertragung LÖSCHT diese Varianten und Dateien im Shop: sie kamen dort dazu, nicht in TILL (shop.push.remote_extras = remove).',
  },
  'shop.item.shop_refused': {
    en: 'The shop refused this product.',
    'de-CH': 'Der Shop hat dieses Produkt abgelehnt.',
  },
  'shop.item.media_failed': {
    en: 'A file of this product did not reach the shop.',
    'de-CH': 'Eine Datei dieses Produkts ist nicht im Shop angekommen.',
  },
  'shop.item.gross_differs': {
    en: 'The price with VAT differs from the shop price you set; both are shown, nothing is rounded away.',
    'de-CH': 'Der Preis mit MWST weicht vom gesetzten Shop-Preis ab; beide werden gezeigt, nichts wird weggerundet.',
  },
  // --- notices ---------------------------------------------------------------------------------------------
  'shop.notice.agent_sees': {
    en: 'An agent sees what it reads from your shop. If you use a cloud model, pick a provider that does not train on your data.',
    'de-CH': 'Ein Agent sieht, was er aus deinem Shop liest. Wenn du ein Cloud-Modell brauchst, wähle einen Anbieter, der nicht mit deinen Daten trainiert.',
  },
  'shop.notice.merchant_owns_app': {
    en: 'The app in Shopify is yours: you created it, and Shopify’s API Terms bind your own use of it.',
    'de-CH': 'Die App in Shopify gehört dir: du hast sie erstellt, und die API-Bedingungen von Shopify gelten für deine eigene Nutzung.',
  },
  'shop.notice.prices_not_gross': {
    en: 'The store does not show prices including VAT, so pushes refuse until you switch it or set shop.push.net_store to push_net.',
    'de-CH': 'Der Shop zeigt keine Preise inklusive MWST, darum verweigern Übertragungen, bis du umstellst oder shop.push.net_store auf push_net setzt.',
  },
  'shop.notice.not_listed': {
    en: 'This product is on no sales channel of the shop (listedOn is empty).',
    'de-CH': 'Dieses Produkt ist auf keinem Verkaufskanal des Shops (listedOn ist leer).',
  },
  'shop.notice.override_in_admin': {
    en: 'In Shopify, set the tax override for this collection once (Settings, Taxes and duties, Switzerland, Add product override).',
    'de-CH': 'Setze in Shopify einmal die Steuer-Ausnahme für diese Sammlung (Einstellungen, Steuern und Zölle, Schweiz, Produkt-Ausnahme hinzufügen).',
  },
  'shop.notice.translations_not_sent': {
    en: 'Texts in other languages stay in TILL in this version; the shop receives the first shop language.',
    'de-CH': 'Texte in weiteren Sprachen bleiben in dieser Version in TILL; der Shop erhält die erste Shop-Sprache.',
  },
  'shop.notice.stock_sync_not_built': {
    en: 'Stock is not sent in this version, even with shop.stock.sync set to push.',
    'de-CH': 'Bestände werden in dieser Version nicht übertragen, auch wenn shop.stock.sync auf push steht.',
  },
  'shop.notice.unpublish': {
    en: 'The push takes this product off the sales channels listed (they left listedOn).',
    'de-CH': 'Die Übertragung nimmt dieses Produkt von den genannten Verkaufskanälen (sie stehen nicht mehr in listedOn).',
  },
  'shop.notice.rule_missing': {
    en: 'The saved view behind this collection is gone; its members in the shop stay as they are.',
    'de-CH': 'Die gespeicherte Ansicht hinter dieser Sammlung ist weg; ihre Mitglieder im Shop bleiben, wie sie sind.',
  },
  'shop.notice.remote_collection_left': {
    en: 'The collection stays in the shop; TILL no longer keeps its members.',
    'de-CH': 'Die Sammlung bleibt im Shop; TILL pflegt ihre Mitglieder nicht mehr.',
  },
  'shop.notice.cache_purge_due': {
    en: 'The shop’s ids and digests kept for this channel are removed when the retention period after the disconnect has passed.',
    'de-CH': 'Die für diesen Kanal gespeicherten IDs und Prüfsummen des Shops werden gelöscht, wenn die Aufbewahrungsfrist nach dem Trennen vorbei ist.',
  },
  'shop.notice.credential_not_owned': {
    en: 'The channel is disconnected. Its credentials belong to the books this copy came from, so they stay where they are.',
    'de-CH': 'Der Kanal ist getrennt. Seine Zugangsdaten gehören zur Buchhaltung, aus der diese Kopie stammt, darum bleiben sie, wo sie sind.',
  },
  'shop.notice.disconnected': {
    en: 'The channel is disconnected and its credentials are deleted from this computer.',
    'de-CH': 'Der Kanal ist getrennt und seine Zugangsdaten sind von diesem Computer gelöscht.',
  },
  // --- channel attention reasons ---------------------------------------------------------------------------
  'shop.attention.api_version_fell_forward': {
    en: 'The store answered with another Admin API version than TILL pins.',
    'de-CH': 'Der Shop hat mit einer anderen Admin-API-Version geantwortet, als TILL festlegt.',
  },
  'shop.attention.api_version_missing': {
    en: 'The store answered without naming its Admin API version (a proxy between may strip it).',
    'de-CH': 'Der Shop hat geantwortet, ohne seine Admin-API-Version zu nennen (ein Proxy dazwischen kann sie entfernen).',
  },
  'shop.attention.credential_expired': {
    en: 'The access expired and could not be renewed.',
    'de-CH': 'Der Zugang ist abgelaufen und liess sich nicht erneuern.',
  },
  'shop.attention.unauthorized': {
    en: 'Shopify refused the credentials.',
    'de-CH': 'Shopify hat die Zugangsdaten abgelehnt.',
  },
  'shop.attention.store_mismatch': {
    en: 'The stored credentials belong to another store than this channel.',
    'de-CH': 'Die gespeicherten Zugangsdaten gehören zu einem anderen Shop als diesem Kanal.',
  },
  'shop.attention.store_price_mode_changed': {
    en: 'The store switched between prices including VAT and net prices. Look at a new preview, then push again.',
    'de-CH': 'Der Shop hat zwischen Preisen inklusive MWST und Nettopreisen gewechselt. Sieh dir eine neue Vorschau an und übertrage dann erneut.',
  },
  'shop.attention.store_currency_changed': {
    en: 'The store now sells in another currency than when it was connected. Disconnect the channel and connect it again.',
    'de-CH': 'Der Shop verkauft jetzt in einer anderen Währung als beim Verbinden. Trenne den Kanal und verbinde ihn neu.',
  },
  'shop.attention.restored_copy': {
    en: 'These books were restored from a backup, so they push nothing to the shop on their own. Disconnect the channel and connect it again to push from here.',
    'de-CH': 'Diese Buchhaltung wurde aus einer Sicherung wiederhergestellt und überträgt darum nichts von sich aus in den Shop. Trenne den Kanal und verbinde ihn neu, um von hier zu übertragen.',
  },
  'shop.attention.no_credential': {
    en: 'The secret store holds no credentials for this channel.',
    'de-CH': 'Der Schlüsselbund hat keine Zugangsdaten für diesen Kanal.',
  },
  // --- scopes (§3b T4) -------------------------------------------------------------------------------------
  'shop.scope.read_products': {
    en: 'read_products: TILL reads a product in full before every write, so nothing is deleted by surprise.',
    'de-CH': 'read_products: TILL liest ein Produkt vor jedem Schreiben vollständig, damit nichts unerwartet gelöscht wird.',
  },
  'shop.scope.write_products': {
    en: 'write_products: the push writes your products.',
    'de-CH': 'write_products: die Übertragung schreibt deine Produkte.',
  },
  'shop.scope.read_publications': {
    en: 'read_publications: TILL reads which sales channels your store has.',
    'de-CH': 'read_publications: TILL liest, welche Verkaufskanäle dein Shop hat.',
  },
  'shop.scope.write_publications': {
    en: 'write_publications: the push puts a product on the sales channels you chose.',
    'de-CH': 'write_publications: die Übertragung stellt ein Produkt auf die gewählten Verkaufskanäle.',
  },
  'shop.scope.read_inventory': {
    en: 'read_inventory: only with shop.stock.sync set to push.',
    'de-CH': 'read_inventory: nur wenn shop.stock.sync auf push steht.',
  },
  'shop.scope.write_inventory': {
    en: 'write_inventory: only with shop.stock.sync set to push.',
    'de-CH': 'write_inventory: nur wenn shop.stock.sync auf push steht.',
  },
  'shop.scope.surplus': {
    en: 'The app holds a scope TILL does not need. Remove it in Shopify’s Dev Dashboard.',
    'de-CH': 'Die App hat eine Berechtigung, die TILL nicht braucht. Entferne sie im Dev Dashboard von Shopify.',
  },
  'shop.scope.unknown': {
    en: 'TILL could not read which scopes the app holds.',
    'de-CH': 'TILL konnte nicht lesen, welche Berechtigungen die App hat.',
  },
  // --- help (both locales, plain words) ---------------------------------------------------------------------
  'shop.help.connects': {
    en: 'The shop module connects to Shopify from this computer. Shopify is a trademark of Shopify Inc.; TILL is not affiliated with or endorsed by Shopify.',
    'de-CH': 'Das Shop-Modul verbindet sich von diesem Computer aus mit Shopify. Shopify ist eine Marke von Shopify Inc.; TILL ist mit Shopify weder verbunden noch von Shopify unterstützt.',
  },
  'shop.help.support_never_asks': {
    en: 'Nobody from TILL ever asks you for your client secret or an access token.',
    'de-CH': 'Niemand von TILL fragt dich je nach deinem Client-Secret oder einem Zugangs-Token.',
  },
  'shop.help.keychain_any_process': {
    en: 'The credentials sit in your login Keychain. Any program you run as your own user can read that item through the security command, so run only programs you trust.',
    'de-CH': 'Die Zugangsdaten liegen in deinem Anmelde-Schlüsselbund. Jedes Programm, das unter deinem Benutzer läuft, kann diesen Eintrag über den Befehl security lesen. Starte darum nur Programme, denen du vertraust.',
  },
  'shop.help.staged_target_by_name': {
    en: 'Files go to the upload address Shopify names. TILL checks that address by its name, not by where the name leads; no secret ever goes there.',
    'de-CH': 'Dateien gehen an die Upload-Adresse, die Shopify nennt. TILL prüft diese Adresse an ihrem Namen, nicht daran, wohin der Name führt; dorthin geht nie ein Geheimnis.',
  },
} as const satisfies Record<string, ShopWords>;

export type ShopMessageKey = keyof typeof SHOP_MESSAGES;

/** The words of one key. */
export function shopWords(key: ShopMessageKey): ShopWords {
  return SHOP_MESSAGES[key];
}

/** A key and its words, the shape every answer carries. */
export function shopMessage(key: ShopMessageKey): { messageKey: ShopMessageKey; words: ShopWords } {
  return { messageKey: key, words: SHOP_MESSAGES[key] };
}

/** A refusal with its message key and words: `error` is the code, `shop.error.<code>` the key. */
export function shopErr(code: string, details: Record<string, unknown> = {}): Err {
  const key = `shop.error.${code}` as ShopMessageKey;
  const words = (SHOP_MESSAGES as Record<string, ShopWords>)[key];
  return err(code, { ...details, ...(words !== undefined ? { messageKey: key, words } : {}) }) as Err;
}
