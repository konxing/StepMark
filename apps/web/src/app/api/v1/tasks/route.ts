import {NextRequest,NextResponse} from "next/server";
import {z} from "zod";
import {singleChoiceContentSchema} from "@stepmark/contracts";
import {getDb} from "@/server/db";
import {ApiError,errorResponse,principalFromRequest} from "@/server/security";
import {getLogicFormOverview,isLogicFormCode} from "@/server/assessment-forms";
import {PUBLIC_DEMO_TASK_IDS} from "@/server/public-assessment-policy";
import {hasLegacyAssessmentHistory,mayContinueLegacyForm} from "@/server/legacy-assessment-access";
export const runtime="nodejs";
export async function GET(request:NextRequest){
  try{
    const p=await principalFromRequest(request);
    const params=new URL(request.url).searchParams;
    const construct=params.get("construct");
    const requestedForm=params.get("form");
    if(!construct || !z.string().regex(/^[a-z][a-z0-9_.-]{2,63}$/).safeParse(construct).success)
      throw new ApiError(400,"INVALID_CONSTRUCT");
    if(requestedForm!==null && (construct!=="reasoning.logic"||!isLogicFormCode(requestedForm)))
      throw new ApiError(400,"INVALID_FORM");
    if(requestedForm){
      const overview=await getLogicFormOverview(p.userId);
      const form=overview.forms.find(f=>f.code===requestedForm)!;
      if(!mayContinueLegacyForm(overview.forms,requestedForm)){
        const historical=hasLegacyAssessmentHistory(overview.forms);
        return NextResponse.json({construct,form:requestedForm,tasks:[],
          status:historical?form.status:"archived",availableAt:historical?form.availableAt:null,notice:overview.interpretation},
          {headers:{"Cache-Control":"private, no-store"}});
      }
    }
    const db=getDb();
    const forms=await db.task.findMany({
      where:{constructCode:construct,publishedAt:{lte:new Date()},formCode:requestedForm??null,
        ...(requestedForm===null?{id:{in:[...PUBLIC_DEMO_TASK_IDS]},version:"demo-1"}:{})},
      orderBy:requestedForm?[{formOrder:"asc"},{id:"asc"}]:[{id:"asc"}],take:20,
      select:{id:true,version:true,content:true,skillCode:true}});
    const completed=await db.assessmentAttempt.findMany({where:{userId:p.userId,taskId:{in:forms.map(f=>f.id)}},
      select:{taskId:true}});
    const done=new Set(completed.map(x=>x.taskId));
    // Explicit whitelist: NEVER leak correctKey, answer explanations, or calibration secrets.
    const tasks=forms.filter(f=>!done.has(f.id)).flatMap(f=>{
      const parsed=singleChoiceContentSchema.safeParse(f.content);
      if(!parsed.success)return [];
      return [{id:f.id,version:f.version,kind:parsed.data.kind,
        skillCode:f.skillCode,prompt:parsed.data.prompt,options:parsed.data.options}];
    });
    return NextResponse.json({construct,tasks,notice:"Original demonstration items; no normative ability estimate."},
      {headers:{"Cache-Control":"private, no-store"}});
  }catch(error){return errorResponse(error);}
}
