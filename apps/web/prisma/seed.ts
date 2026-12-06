import {PrismaClient} from "../src/generated/prisma/client";
import {PrismaPg} from "@prisma/adapter-pg";
import bank from "./original-logic-bank-v1.json" with {type:"json"};

const url=process.env.DATABASE_URL;
if(!url)throw new Error("DATABASE_URL required");
const db=new PrismaClient({adapter:new PrismaPg({connectionString:url,max:2,connectionTimeoutMillis:3000})});

async function main(){
  await db.$transaction(async tx=>{
    await tx.construct.upsert({where:{code:bank.construct.code},update:{},create:bank.construct});
    for(const {publishedAt,...task} of bank.tasks){
      await tx.task.upsert({where:{id:task.id},update:{},create:{...task,publishedAt:new Date(publishedAt)}});
    }
  },{timeout:20_000});
  process.stdout.write("Seeded demo tasks and two independent uncalibrated reasoning forms.\n");
}
main().finally(()=>db.$disconnect()).catch(()=>{process.stderr.write("Seed failed\n");process.exitCode=1;});
