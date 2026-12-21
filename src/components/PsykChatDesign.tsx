import {useEffect,useRef,useState} from 'react'
import type {ChangeEvent, ReactNode} from 'react'
import {Icon} from './DesignIcons'

import type {Preferences,usePreferences} from './usePreferences'

export function Avatar({prefs}:{prefs:Preferences}){
 return <span className="profile-avatar" aria-hidden="true">{prefs.photo?<img src={prefs.photo} alt="" />:(prefs.name.trim()[0]||'V').toUpperCase()}</span>
}
async function decodeProfilePhoto(file:File){
 if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>5*1024*1024)throw new Error('Escolha uma imagem JPG, PNG ou WebP de até 5 MB.')
 const url=URL.createObjectURL(file)
 try{
  const image=new Image();image.src=url;await image.decode()
  const side=Math.min(image.naturalWidth,image.naturalHeight);if(!side)throw new Error('A imagem está vazia.')
  const canvas=document.createElement('canvas');canvas.width=canvas.height=192
  const context=canvas.getContext('2d');if(!context)throw new Error('Não foi possível preparar a foto.')
  context.drawImage(image,(image.naturalWidth-side)/2,(image.naturalHeight-side)/2,side,side,0,0,192,192)
  return canvas.toDataURL('image/webp',.9)
 }finally{URL.revokeObjectURL(url)}
}
const photos=[['brand','P do PsykChat'],['clipboard-list','Prancheta'],['book-open','Livro'],['compass','Bússola'],['feather','Pena'],['brain','Memória']] as const;
export function Brand({wordmark=false}:{wordmark?:boolean}){
  return wordmark?<span className="brand-wordmark" role="img" aria-label="PsykChat"/>:<span className="brand-symbol" aria-hidden="true"/>
}
type SettingsTab='general'|'memory'|'personality'
type SettingsProps={tab:SettingsTab;selectTab:(target:SettingsTab)=>void;back:()=>void;prefs:Preferences;update:ReturnType<typeof usePreferences>['update'];children:ReactNode}
export function Settings({tab,selectTab,back,prefs,update,children}:SettingsProps){
 const picker=useRef<HTMLInputElement>(null)
 const [status,setStatus]=useState('')
 async function onPhoto(e:ChangeEvent<HTMLInputElement>){
  const f=e.currentTarget.files?.[0];e.currentTarget.value='';if(!f)return
  try{update('photo',await decodeProfilePhoto(f));setStatus('Foto atualizada.')}catch(error){setStatus(error instanceof Error?error.message:'Não foi possível abrir a foto.')}
 }
 return <section className="design-settings" data-visual-regions aria-labelledby="settings-title">
   <div className="settings-heading"><button className="plain-action" type="button" onClick={back}><Icon name="arrow-left"/> Voltar ao chat</button><h1 id="settings-title">Configurações</h1><nav className="settings-tabs" aria-label="Seções de configurações"><button type="button" aria-current={tab==='general'?'page':undefined} onClick={()=>selectTab('general')}><Icon name="user-round"/>Geral</button><button type="button" aria-current={tab==='memory'?'page':undefined} onClick={()=>selectTab('memory')}><Icon name="brain"/>Memória</button><button type="button" aria-current={tab==='personality'?'page':undefined} onClick={()=>selectTab('personality')}><Icon name="compass"/>Personalidade</button></nav></div>
   {tab==='general'?<section className="settings-content" aria-labelledby="settings-general"><h2 id="settings-general">Geral</h2>
     <section className="settings-group"><h3><Icon name="user-round"/>Perfil</h3>
       <div className="settings-row"><div className="profile-photo-label"><Avatar prefs={prefs}/><strong>Foto de perfil</strong></div><div className="profile-photo-actions"><input aria-label="Arquivo da foto de perfil" ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={onPhoto}/><button type="button" onClick={()=>picker.current?.click()}>Trocar foto</button>{prefs.photo&&<button type="button" className="plain-action" onClick={()=>{update('photo','');setStatus('Foto removida.')}}>Remover</button>}</div></div>{status&&<p role="status" className="setting-status">{status}</p>}
       <div className="settings-row"><label htmlFor="pref-name"><strong>Nome</strong><small>Como você aparece no PsykChat</small></label><input id="pref-name" value={prefs.name} maxLength={40} onChange={e=>update('name',e.target.value)}/></div>
     </section>
     <section className="settings-group"><h3><Icon name="volume-2"/>Idioma e voz</h3>
       <div className="settings-row"><label htmlFor="pref-language"><strong>Idioma</strong><small>Preferência salva para a integração</small></label><select id="pref-language" value={prefs.language} onChange={e=>update('language',e.target.value)}><option value="pt-BR">Português (Brasil)</option><option value="en-US">English (US)</option></select></div>
       <div className="settings-row"><label htmlFor="pref-voice"><strong>Voz do narrador</strong><small>Preferência para a leitura das respostas</small></label><select id="pref-voice" value={prefs.voice} onChange={e=>update('voice',e.target.value)}><option value="isadora">Isadora</option><option value="debora">Débora</option><option value="davi">Davi</option><option value="kaua">Kauã</option></select></div>
     </section>
     <section className="settings-group"><h3><Icon name="aperture"/>Avatares dos agentes</h3>{([{key:'mentor',label:'Mentor'},{key:'auditor',label:'Auditor'},{key:'counselor',label:'Conselheiro'}] as const).map(({key,label})=>{
       const option=photos.find(x=>x[0]===prefs[key])??photos[0]
       return <div className="settings-row" key={key}><label htmlFor={'pref-'+key}>{label}</label><div className="agent-avatar-control"><span>{option[0]==='brand'?<Brand/>:<Icon name={option[0]}/>}</span><select id={'pref-'+key} value={option[0]} onChange={e=>update(key,e.target.value)}>{photos.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></div></div>
     })}</section>
   </section>:children}
 </section>
}
type ModalProps={title:string;description?:string;close:()=>void;children:ReactNode}
export function DesignModal({title,description,close,children}:ModalProps){
 const dialog=useRef<HTMLDialogElement>(null)
 useEffect(()=>{const node=dialog.current;if(!node)return;const previous=document.activeElement instanceof HTMLElement?document.activeElement:null
  if(typeof node.showModal==='function')node.showModal();else node.setAttribute('open','')
  node.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
  return()=>{if(typeof node.close==='function')node.close();else node.removeAttribute('open');previous?.focus({preventScroll:true})}
 },[])
 return <dialog className="design-dialog" ref={dialog} aria-label={title} onCancel={e=>{e.preventDefault();close()}}><header><div><h2>{title}</h2>{description&&<p>{description}</p>}</div><button type="button" className="icon-action" aria-label="Fechar" onClick={close}><Icon name="x"/></button></header>{children}</dialog>
}
