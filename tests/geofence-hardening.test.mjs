import test from 'node:test';
import assert from 'node:assert/strict';
import { networkFor } from '../workplace-network.js';
import { validateWorkplace } from '../api/manager-workplaces.js';
import { flagTexts, locationSummary, mapUrl } from '../punch-location.js';

test('the Wi-Fi button turns the connection address into the workplace network',()=>{
 assert.equal(networkFor('203.0.113.7'),'203.0.113.7/32');
 assert.equal(networkFor('2001:db8:1234:5678:9abc::1'),'2001:db8:1234:5678::/64');
 assert.equal(networkFor('2001:db8::1'),'2001:db8:0:0::/64');
 for(const bad of [null,'','x','1:2:3:4:5:6:7:8:9']) assert.equal(networkFor(bad),null);
});
test('workplace saves accept an optional list of internet addresses',()=>{
 const base={id:null,name:'Main St',address:'',latitude:43.65,longitude:-79.38,radiusMetres:50,isActive:true,employeeIds:[]};
 assert.equal(validateWorkplace(base).allowedNetworks,undefined,'left out = unchanged');
 assert.deepEqual(validateWorkplace({...base,allowedNetworks:[' 203.0.113.7/32 ','2001:db8::/64']}).allowedNetworks,['203.0.113.7/32','2001:db8::/64']);
 assert.deepEqual(validateWorkplace({...base,allowedNetworks:[]}).allowedNetworks,[]);
 for(const bad of ['203.0.113.7',['<script>'],Array(11).fill('203.0.113.7'),[7]]) assert.equal(validateWorkplace({...base,allowedNetworks:bad}),null);
});
test('managers read where a punch was made and why it is flagged',()=>{
 const loc={workplace:'Main St',distanceMetres:12,accuracyMetres:9,latitude:43.65,longitude:-79.38,networkCity:'Ottawa',networkDistanceKm:352,device:'computer_browser',flags:['computer_browser','network_far','mystery']};
 assert.equal(locationSummary(loc),'Main St: 12 m from centre (±9 m) · computer browser');
 assert.deepEqual(flagTexts(loc),["Made from a computer's web browser",'Internet connection about 352 km away (Ottawa)','Needs review']);
 assert.match(mapUrl(loc),/^https:\/\/www\.openstreetmap\.org\/\?mlat=43\.650000&mlon=-79\.380000/);
 assert.equal(mapUrl({}),null);assert.deepEqual(flagTexts(undefined),[]);assert.equal(locationSummary(null),'');
});
