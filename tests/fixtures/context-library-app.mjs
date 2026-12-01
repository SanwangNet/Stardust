import { createStardustServer } from "../../apps/server/dist/app.js";

const model={
  chatContext:async messages=>JSON.stringify(messages).includes("成功经历") ? "读取到更新后的经历" : "测试回复",
  compressContext:async(_model,_prompt,xml)=>{
    process.send?.({type:"dispatch",xml});
    if(process.env.STARDUST_TEST_HOLD==="1" && xml.includes("固定挂起"))return new Promise(()=>{});
    if(!xml.includes("<short-term>"))return JSON.stringify({operations:[]});
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    const target=/<summary id="([^"]+)" version="(\d+)"/.exec(xml);
    return JSON.stringify({operations:[target ? {type:"update",target:target[1],version:Number(target[2]),sources,content:"成功经历：项目已完成。"} : {type:"create",sources,content:"开始项目计划。"}]});
  },
};
let channelChat;
const app=createStardustServer({setupService:{getInitializationState:()=>({initialized:true}),getSetupConfig:()=>({web:{title:"Stardust"}})},
  extensionManager:{restore:async()=>{},shutdown:async()=>{},availableTools:()=>[],availableTargets:()=>[],setChannelChat:fn=>{channelChat=fn;}},modelService:model,startConversations:true});
app.listen(0,"127.0.0.1",()=>process.send?.({type:"listening",port:app.address().port}));
process.on("message",message=>{
  if(message==="close"){app.closeAllConnections();app.close(()=>process.exit(0));}
  if(message?.type==="qq")void channelChat(message.value,new AbortController().signal,async()=>({status:"delivered"}))
    .then(()=>process.send?.({type:"qq-done",id:message.value.messageId}),error=>process.send?.({type:"qq-error",id:message.value.messageId,error:String(error)}));
});
