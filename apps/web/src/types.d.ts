export type Guard=(action:()=>unknown,options?:{reloadOnError?:boolean})=>(event?:Event)=>Promise<void>;
export type Review={version:number|string;vendor:string;number:string;amount:string;currency:string;date:string;expenseAccount:string};
export interface Invoice{id:string;status:string;receivedAt:string;mediaType:string;review:Review|null;paidOn?:string;supplierHolds?:string;credited?:string;applied?:string;view?:string;supplierKey?:string;creditNote?:{invoice:string;number:string;amount:string;date:string;currency:string}}
export interface Leg{state:string;canRecordAdvance:boolean;changed:boolean;paysOpening:boolean;usedAs?:string;id:string;description:string;currency:string;date:string|null;amount:string;fee:string|null;revision:number|string;category?:string;suggestion?:string;openingPayment?:{id:string;amount:string;date:string}}
export interface Advance{id:string;bankId:string;description:string;date:string;vendor:string;currency:string;amount:string;remaining:string;applications:{id:string;invoice:string;amount:string;date:string}[]}
export interface State{docs:Invoice[];bank:Leg[];advances:Advance[];accounts:{type:string;id:string;name:string}[];previewPort:number;previewOrigin:string|null;installable:boolean;updateHistory?:boolean}
export interface Context{guard:Guard;state:State;refresh:()=>Promise<void>;setQuery:(q:string)=>void}
export interface Options{rpId:string;challenge:string;credentials:string[]}
