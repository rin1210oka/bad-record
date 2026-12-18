import {useCallback,useEffect,useRef,useState} from 'react';
import {clientRequest} from '../lib/client-backend';

export function usePage<T>(endpoint:string,filters:object,enabled=true,revision=0){
  const key=JSON.stringify(filters);
  const generation=useRef(0),busy=useRef(false),cursorRef=useRef<string|null>(null);
  const [items,setItems]=useState<T[]>([]),[cursor,setCursor]=useState<string|null>(null);
  const [loading,setLoading]=useState(enabled),[error,setError]=useState('');
  const load=useCallback(async(more=false)=>{
    if(!enabled||more&&(!cursorRef.current||busy.current))return;
    const sequence=more?generation.current:++generation.current;
    busy.current=true;setLoading(true);setError('');
    if(!more){cursorRef.current=null;setCursor(null);setItems([]);}
    try{
      const result=await clientRequest<{items:T[];cursor:string|null}>(endpoint,'GET',{...JSON.parse(key),cursor:more?cursorRef.current:null});
      if(sequence!==generation.current)return;
      setItems(old=>{if(!more)return result.items;const keyOf=(item:T)=>{const row=item as {id?:string;matchId?:string};return row.id??row.matchId;};const combined=new Map(old.map(item=>[keyOf(item),item]));for(const item of result.items)combined.set(keyOf(item),item);return [...combined.values()];});
      cursorRef.current=result.cursor;setCursor(result.cursor);
    }catch(e){if(sequence===generation.current)setError((e as Error).message);}
    finally{if(sequence===generation.current){busy.current=false;setLoading(false);}}
  },[endpoint,key,enabled,revision]);
  useEffect(()=>{if(enabled)void load();else{setItems([]);setError('');setLoading(false);setCursor(null);cursorRef.current=null;}return()=>{generation.current++;busy.current=false;}},[load,enabled]);
  const sentinel=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const target=sentinel.current;
    if(!target||!cursor||loading||error||!enabled)return;
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting))void load(true);},{rootMargin:'100px'});
    observer.observe(target);return()=>observer.disconnect();
  },[cursor,loading,error,enabled,load]);
  return {items,loading,error,cursor,sentinel,more:()=>load(true),reload:()=>load()};
}
