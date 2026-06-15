import 'dotenv/config'; import pg from 'pg'; import winston from 'winston';
import { Database } from '@nomik/platform';
import { PostgresInvoicingRepository } from './src/modules/invoicing/infrastructure/PostgresInvoicingRepository';
import { CreateDraftInvoice } from './src/modules/invoicing/application/CreateDraftInvoice';
import { PassthroughTaxProvider } from './src/modules/invoicing/domain/ports';
const SU=process.env.SUPERUSER_DATABASE_URL!; const su=new pg.Client({connectionString:SU}); const log=winston.createLogger({silent:true});
const db=new Database({host:process.env.POSTGRES_HOST||'localhost',port:parseInt(process.env.POSTGRES_PORT||'15432'),database:process.env.POSTGRES_DB||'agentworkspace_auth',username:process.env.POSTGRES_USER||'agentworkspace_app',password:process.env.POSTGRES_PASSWORD||'postgres',assertLeastPrivilege:true} as any,log);
async function main(){await su.connect();await db.connect();const ws=crypto.randomUUID();
const o=(await su.query(`INSERT INTO auth.users (email,display_name,password_hash) VALUES ('p@p.local','P','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0];
await su.query(`SELECT set_config('app.current_workspace',$1,false)`,[ws]);await su.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'p',$2)`,[ws,o.id]);await su.query(`SELECT set_config('app.current_workspace','',false)`);
try{await db.runInWorkspace({workspaceId:ws},async()=>{const c=new CreateDraftInvoice(new PostgresInvoicingRepository(db,log),new PassthroughTaxProvider());
const d=await c.execute({currency:'EUR',customerName:'Acme',lines:[{description:'x',quantity:10,unitPriceMinor:15000,taxRatePercent:20}]});
console.log('DRAFT:',JSON.stringify({status:d.status,number:d.number,lines:d?.lines?.length,subtotal:d.subtotalMinor,credited:(d as any).creditedMinor}));});}
catch(e){console.error('THREW:',(e as Error).message);}
finally{await su.query(`DELETE FROM workspace.record_link WHERE workspace_id=$1`,[ws]);await su.query(`DELETE FROM workspace.record WHERE workspace_id=$1`,[ws]);await su.query(`DELETE FROM workspace.object_type WHERE workspace_id=$1`,[ws]);await su.query(`DELETE FROM workspace.number_sequence WHERE workspace_id=$1`,[ws]);await su.query(`DELETE FROM workspace.workspaces WHERE id=$1`,[ws]);await su.end();}}
main();
