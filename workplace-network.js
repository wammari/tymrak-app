// The workplace's address as a network: one IPv4 address, or the /64 block an IPv6 home or
// business connection hands out (a phone's own IPv6 address changes inside it).
export function networkFor(address){
 if(!address)return null;
 if(/^\d{1,3}(\.\d{1,3}){3}$/.test(address))return `${address}/32`;
 if(!address.includes(':'))return null;
 const [head,tail='']=address.toLowerCase().split('::');const left=head?head.split(':'):[],right=tail?tail.split(':'):[];
 if(left.length+right.length>8)return null;
 const groups=address.includes('::')?[...left,...Array(8-left.length-right.length).fill('0'),...right]:left;
 if(groups.length!==8)return null;
 return `${groups.slice(0,4).map(g=>g.replace(/^0+(?=.)/,'')).join(':')}::/64`;
}
