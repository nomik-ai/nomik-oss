// 🟡 INFRASTRUCTURE — admit the MASS-INTEGRATION marketplace kinds into the
// workspace.connector_binding `kind` CHECK (MISSING-CONNECTORS spec, descriptor-driven).
//
// Same "drop whatever kind-check exists, re-add the FULL cumulative list" idiom as
// 186 (the durable lesson: copy the LATEST list, never an older snapshot). KINDS_UP
// = 186's superset ∪ the marketplace seed batch. As descriptor tiers land, extend
// the MARKETPLACE block below in lockstep with CONNECTOR_KINDS. Widening an IN-list
// CHECK can't violate any existing row; idempotent.

const BASE = `
        'stripe','slack','github',
        'anthropic','openai','google','deepseek',
        'openrouter','groq','cerebras','together','fireworks','deepinfra',
        'mistral','xai','moonshot','zai','qwen','perplexity',
        'azure_openai','self_hosted','custom_llm',
        'hubspot','notion','linear','google_workspace',
        'salesforce','jira','intercom','zendesk',
        'whatsapp','twilio','vapi',
        'qonto','revolut','wise',
        'mercury','brex','ramp',
        'plaid','gocardless',
        'lemon_squeezy','paddle',
        'supabase','airtable','cloudflare',
        'zapier',
        'livekit_voice','deepgram','cartesia',
        'quickbooks'
`;

// MASS-INTEGRATION marketplace (descriptor-driven). Extend in lockstep with
// marketplace/descriptors.ts as tiers are added.
const MARKETPLACE = `
        'apollo_io','klaviyo','shipstation','posthog','calendly','linkedin',
        'shopify','docusign','instagram','pipedrive','microsoft_365','google_business_profile',
        'mailchimp','asana','xero','fireflies','buffer','typeform',
        'harvest','jobber','okta','pandadoc','toggl','clio',
        'mindbody','otter','square','bonsai','glofox','microsoft_entra',
        'zoom','gorgias','honeybook','mixpanel','freshbooks','housecall_pro',
        'cal_com','easypost','airbnb','canva','freshdesk','rippling',
        'amplitude','datadog','inflow','make','pagerduty','productboard',
        'youtube','donorbox','etsy','bamboohr','bloomerang','dealersocket',
        'faire','follow_up_boss','tekmetric','tiktok','whatsapp_business','amazon_seller',
        'booking_com','clickup','g2','google_meet','reddit','trustpilot',
        'clearbit','convertkit','google_analytics','google_search_console','meta_ads','shippo',
        'wordpress','amazon','attio','cdk','crunchbase','facebook',
        'flexport','help_scout','lightspeed','mls','sentry','todoist',
        'trello','webflow','yelp','beehiiv','bullhorn','clay',
        'crisp','delighted','descript','fathom','hunter_io','simplepractice',
        'toast','aftership','bill_com','carta','dropbox','fleetio',
        'github_actions','givebutter','google_ads','gusto','indeed','monograph',
        'mycase','netsuite','recruiterflow','shipbob','shopmonkey','1password',
        'aisle_planner','ams360','ark_tms','autotrader','cars_com','customer_io',
        'deepl','docparser','fedex','figma','fresha','front',
        'google_workspace_admin_sdk','jamf','kvcore','launchdarkly','loom','microsoft_intune',
        'n8n','postmark','truckstop_com','ups','vagaro','vinsolutions',
        'adobe_acrobat','agencybloc','alldata','app_store_connect','appbot','avalara',
        'booksy','carfax','chartmogul','coachaccountable','confluence','dependabot',
        'dext','docsend','dubsado','erank','expensify','google_alerts',
        'google_trends','instantly','invoice_ninja','jane','kajabi','karbon',
        'knowbe4','later','lawpay','opentable','programa','redtail',
        'segment','statsig','statuspage','substack','tenantcloud','veryfi',
        'visualping','wealthbox','woocommerce','zillow','7shifts','appcues',
        'autocheck','autoleap','baselane','bqe_core','capterra','cargurus',
        'ccc_one','ebay','factor','fohlio','geotab','gingr',
        'gong','google_flights','grain','greenhouse','homebase','houzz_pro',
        'hubdoc','ignition','innago','intercom_articles','jotform','lawtoolbox',
        'loop_returns','marketman','moego','mycarrier','nhtsa_api','onfleet',
        'openphone','paperbell','partstech','paypal','pixieset','planning_pod',
        'procore','product_hunt','refiner','resy','riverside','route4me',
        'samsara','servicetitan','showingtime','smartvault','squarespace','studio_ninja',
        'survicate','teachable','terraform','twitter_x','uptime_robot','vanta',
        'visible_vc','volunteer_management_tool','vrbo','wild_apricot','wizer','zendesk_guide',
        'zonos','activecampaign','acv_auctions','adesa','aftershoot','ahrefs',
        'aircall','airwallex','amazon_business','angellist_talent','angi','apartments_com',
        'appfolio','appfollow','applied_epic','ashby','autosist','autura',
        'availity','avalara_avatax','avvo','backblaze','beamer','betteruptime',
        'birdeye','black_book','black_diamond','bombora','buildium','builtwith',
        'bullhorn_middle_office','bullhorn_timesheets','buzzsprout','canny','caqh','carrd',
        'circle','clerky','cloudbeds','clover','contra','coupa',
        'covermymeds','cq','curve','cvent','dall_e','damage_id',
        'dat_load_board','dealerrater','dealhub','dentrix','descartes_visual_compliance','detrack',
        'discord','doordash','dotloop','double_the_donation','drata','driveroo',
        'dropbox_sign','duoplane','dutify','enterprise_arms','eventbrite','exhibitly',
        'expedia','ezlynx','facebook_dms','facebook_groups','facebook_marketplace','fillout',
        'fleetcor','flxpoint','fossa','frame_io','freshservice','fullstory',
        'glossgenius','google_cloud','google_lead_forms','google_merchant','google_play_console','helium_10',
        'helpscout_docs','hemlane','hertz_business','heyreach','hiscox','hootsuite',
        'hotjar','instagram_shop','insureon','judge_me','keepa','kubernetes',
        'la_growth_machine','lateshipment_com','leadfeeder','lever','little_hotelier','manheim_market_report',
        'marmalead','midjourney','mitchell','mitchell_1','monday_com','motive',
        'neverbounce','next_insurance','noticeable','onfido','open_dental','opsgenie',
        'opus_clip','panther','paperless_pipeline','paynearme','pic_time','podium',
        'pricelabs','proofpoint','proship','qima','rb2b','realtor_com_lead_inbox',
        'recharge','record360','referral_factory','refunzo','relay_bank','remindlo',
        'rentredi_screening','returnlogic','reynolds_reynolds','rocketlane','route','sanction_scanner',
        'sellerqi','selly_automotive','semrush','sensitech','shiphazmat','shootproof',
        'skyslope','smartlead_ai','smoobu','snyk','sonarqube','sps_commerce',
        'sumsub','tally','tave','teamwork','the_knot','thumbtack',
        'time_to_pet','tive','tolt','track1099','tracker_rms','tradetab',
        'trainerize','travefy','travel_booster','traxero','tremendous','tripadvisor',
        'trivy','turbotenant','typefully','uber_eats','unbounce','upwork',
        'usps','verizon_connect','wave','welcome_to_the_jungle','wellfound','wex_fleet',
        'wheelhouse','whova','widewail','xtrachef','zerobounce','zocks',
        'zoominfo','lexware_office','sevdesk','visma_eaccounting','pennylane','datev',
        'exact_online','fortnox','holded','fakturownia','fatture_in_cloud','messagebird',
        'dhl','inpost','ringover','prestashop','acube_einvoicing','storecove',
        'yousign','brevo','getresponse','helloasso','signicat','allegro',
        'bol_com','mirakl','gocardless_bank_data','tink','truelayer','mollie',
        'deel','payfit','personio','onoffice','ubiflow','idealista',
        'immoscout24','sendcloud','pleo','vies_vat','a3_wolterskluwer','cegid_loop',
        'dinero','e_conomic','sellsy','poweroffice_go','teamsystem','tripletex',
        'tiime','moneybird','quipu','wfirma','shore','phorest',
        'swan','edenred','swile','bunq','finom','klarna',
        'cm_com','sinch','vonage','telnyx','axonaut','nocrm',
        'teamleader','colissimo','mondial_relay','postnl','postnord','dpd',
        'gls','agicap','handelsregister_de','pappers','companies_house_uk','shopware',
        'mitid','bankid_se','franceconnect','aruba_einvoicing','peppol_access_point','aruba_einvoice_it',
        'chorus_pro_fr','ksef_pl','avalara_einvoicing','chorus_pro','docaposte_seres_pa','qvalia',
        'pagero','skribble','universign','scrive','mailjet','organilog',
        'synchroteam','iraiser','didomi','veriff','idnow','cdiscount_octopia',
        'fnac_darty','kaufland_marketplace','manomano','otto_market','zalando_partner','lengow',
        'powens','bridge_api','klarna_kosma','yapily','sumup','viva_com',
        'adyen','factorial','hibob','lucca','remote','sage_payroll',
        'sd_worx','silae','apimo','reapit','estatesync','funda',
        'immobiliare_it','leboncoin','seloger','link_mobility','shipmondo','webshipper',
        'boxtal','payhawk','spendesk','quaderno','taxdoo','sovos',
        'fonoa','aeat_sii_es','chift','dougs','buchhaltungsbutler','yuki',
        'contasimple','fattura24','shine','n26_business','tide','boursorama_pro',
        'anytime','poste_italiane','societe_com','benevity','ecosio','galaxy_gateway',
        'signwell','praxedo','joblogic','sortly','candis','billy',
        'e_boekhouden','ebp','fastbill','sage_accounting','snelstart','twinfield',
        'sage_es','infakt','simplybook_me','doctolib','timify','idin',
        'treezor','pluxee','memo_bank','holvi','riverty','salesflare',
        'brt','bring','correos','evri','kavkom','ovh_telephony',
        'zadarma','kvk_nl','diabolocom','lightspeed_ecom','itsme','spid_cie',
        'basware','tradeshift','openapi_sdi','edicom','comarch_einvoicing','namirial_esaw',
        'oodrive_sign','comarch_erp','sarbacane','bigchange','twimm','kizeo_forms',
        'axeptio','usercentrics','vosfactures','fourthline','ubble','back_market',
        'emag_marketplace','mangopay','idealo','channable','satispay','assoconnect',
        'enable_banking','salt_edge','payplug','nexi_xpay','multisafepay','saferpay',
        'tpay','fintecture','ideal','cegid','lano','papaya_global',
        'workday','hektor','brainbay','fotocasa','otodom','rightmove',
        'nshift','shippingbo','mooncard','soldo','dragn_survey','lovat',
        'marosa','maesn','henrri','rakuten_fr','veepee','lemonway',
        'beezup','channeladvisor','linxo_connect','neonomics','tarabut','stancer',
        'buckaroo','blik','nibelis','flowfact','zoopla','threecx',
        'packlink_pro','octobat','bpost','chronopost'
`;

const KINDS_UP = `${BASE},${MARKETPLACE}`;
const KINDS_DOWN = BASE; // revert to the pre-187 (186) list

exports.up = async function (pool) {
  return pool.query(`
    DO $kind_check$
    DECLARE
      ck_name TEXT;
    BEGIN
      FOR ck_name IN
        SELECT con.conname
          FROM pg_constraint con
          JOIN pg_class cls ON cls.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname = 'workspace'
           AND cls.relname = 'connector_binding'
           AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) ILIKE '%kind%'
      LOOP
        EXECUTE format('ALTER TABLE workspace.connector_binding DROP CONSTRAINT %I', ck_name);
      END LOOP;
    END
    $kind_check$;

    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN (${KINDS_UP}));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.connector_binding DROP CONSTRAINT IF EXISTS connector_binding_kind_check;
    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN (${KINDS_DOWN}));
  `);
};
