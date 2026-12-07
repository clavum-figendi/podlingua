import {fetchMedia} from './library-services.js';
import {AUDIO_RELAY_ENDPOINT, supportsAudioRelay, relayRequest} from './relay-client.js';
export {AUDIO_RELAY_ENDPOINT, supportsAudioRelay};
// Independent serverless app account; no personal server or VPN route.
export async function fetchRelayAudio(url,{consent=false,signal,onProgress,maxMB=100,fetchFn=fetch,endpoint=AUDIO_RELAY_ENDPOINT}={}){
 if(!consent)throw new Error('Permission is required to send this recording URL through the Podlingua relay.');
 if(!supportsAudioRelay(url))throw new Error('This publisher is not supported by the Podlingua relay yet.');
 if(!endpoint)throw new Error('Assisted audio download is currently unavailable. Use the publisher download option.');
 let relayError;try{return await fetchMedia(url,{signal,onProgress,maxMB:Math.min(maxMB,200),fetchFn:async(_,options)=>{const response=await relayRequest(endpoint,url,options.signal,fetchFn);if(response.status===429)relayError=new Error('The shared audio relay is busy or has reached its safety allowance. Try later, or save the publisher audio manually.');else if(!response.ok)relayError=new Error(`The audio relay could not retrieve this recording (HTTP ${response.status}). Try the publisher download instead.`);return response;}});}catch(error){if(relayError)throw relayError;if(error.code==='MEDIA_NETWORK_BLOCKED')throw new Error('Could not reach the Cloudflare audio relay. Check your connection, try later, or use the manual download option.');throw error;}
}
