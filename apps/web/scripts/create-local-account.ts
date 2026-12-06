import {z} from "zod";
import {loadEnvConfig} from "@next/env";
import {config as loadEnvironment} from "dotenv";
import {resolveRuntimePaths} from "@stepmark/core/node/runtime-paths";
import {getDb} from "../src/server/db";
import {hashPassword,normalizedEmail} from "../src/server/security";

async function main(){
  if(process.argv.length!==3||process.stdin.isTTY)throw new Error("INVALID_INPUT");
  const setup=process.argv[2]==="--setup-stdin";
  const emailSchema=z.email().max(254);
  const manualEmail=setup?null:emailSchema.safeParse(normalizedEmail(process.argv[2]??""));
  if(manualEmail&&!manualEmail.success)throw new Error("INVALID_INPUT");
  if(!setup){
    const paths=resolveRuntimePaths(import.meta.url);
    if(paths.layout)loadEnvironment({path:paths.envFiles,quiet:true});
    else loadEnvConfig(process.cwd(),false,{info(){},error(){}});
  }
  if(!process.env.DATABASE_URL)throw new Error("DATABASE_NOT_CONFIGURED");
  const database=new URL(process.env.DATABASE_URL);
  if(!["postgresql:","postgres:"].includes(database.protocol)||
     !["localhost","127.0.0.1","[::1]"].includes(database.hostname)){
    throw new Error("LOCAL_DATABASE_REQUIRED");
  }
  process.stdin.setEncoding("utf8");
  let input="";
  for await(const chunk of process.stdin){
    input+=chunk;
    if(input.length>(setup?4096:132))throw new Error("INVALID_INPUT");
  }
  let emailInput=process.argv[2]??"";
  let password=input.replace(/\r?\n$/u,"");
  if(setup){
    let request:unknown;
    try{request=JSON.parse(input);}catch{throw new Error("INVALID_INPUT");}
    const parsed=z.object({email:z.string().max(254),password:z.string().max(128)}).safeParse(request);
    if(!parsed.success)throw new Error("INVALID_INPUT");
    emailInput=parsed.data.email;
    password=parsed.data.password;
  }
  const email=manualEmail??emailSchema.safeParse(normalizedEmail(emailInput));
  if(!email.success)throw new Error("INVALID_INPUT");
  if(/[\r\n]/u.test(password))throw new Error("INVALID_INPUT");
  const passwordHash=await hashPassword(password);
  const db=getDb();
  try{
    await db.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('stepmark-account-bootstrap', 0))`;
      const existing=await tx.credential.findUnique({where:{email:email.data},select:{id:true}});
      if(existing)throw new Error("ACCOUNT_EXISTS");
      const active=await tx.credential.findFirst({
        where:{verifiedAt:{not:null},user:{deletedAt:null}},select:{id:true}
      });
      if(active)throw new Error("BOOTSTRAP_ALREADY_COMPLETE");
      await tx.user.create({data:{credential:{create:{email:email.data,passwordHash,verifiedAt:new Date()}}}});
    });
    console.log("已建立本机账号，可在 http://127.0.0.1:8080/login 登录。");
  }finally{await db.$disconnect();}
}

void main().catch(error=>{
  const message=error instanceof Error?error.message:"";
  if(process.argv[2]==="--setup-stdin"){
    const codes=["ACCOUNT_EXISTS","BOOTSTRAP_ALREADY_COMPLETE","INVALID_PASSWORD","INVALID_INPUT","DATABASE_NOT_CONFIGURED","LOCAL_DATABASE_REQUIRED"];
    console.error(codes.includes(message)?message:"ACCOUNT_CREATE_FAILED");
  }
  else if(message==="ACCOUNT_EXISTS")console.error("该账号已存在，请使用原账号登录。");
  else if(message==="BOOTSTRAP_ALREADY_COMPLETE")console.error("已有可用邮箱账号。请用管理员账户在「账户与设置」添加用户。");
  else if(message==="INVALID_PASSWORD"||message==="INVALID_INPUT")console.error("请输入有效邮箱和 12 到 128 字符的密码。");
  else if(message==="DATABASE_NOT_CONFIGURED")console.error("请在网站环境文件配置 DATABASE_URL。");
  else if(message==="LOCAL_DATABASE_REQUIRED")console.error("本机建号只接受本机 PostgreSQL 地址。");
  else console.error("无法建立账号。请检查本机 PostgreSQL、数据库配置和迁移。");
  process.exitCode=1;
});
