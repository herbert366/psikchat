import {useEffect,useState} from 'react'

const prefsKey='psykchat.appearance.v1'
export type Preferences={name:string; photo:string; theme:'light'|'dark'; language:string; voice:string; mentor:string; auditor:string; counselor:string}
const defaults:Preferences={name:'Você',photo:'',theme:'light',language:'pt-BR',voice:'isadora',mentor:'brand',auditor:'clipboard-list',counselor:'book-open'}
export function usePreferences(){
 const [prefs,set]=useState<Preferences>(()=>{try{return {...defaults,...JSON.parse(localStorage.getItem(prefsKey)||'{}')}}catch{return defaults}})
 const update=<K extends keyof Preferences>(key:K,value:Preferences[K])=>set(prev=>({...prev,[key]:value}))
 useEffect(()=>{try{localStorage.setItem(prefsKey,JSON.stringify(prefs))}catch{/* The session can still use the selected appearance. */}},[prefs])
 return {prefs,update}
}
