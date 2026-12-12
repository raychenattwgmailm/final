const assert = require('assert');
const fs = require('fs');

const source = fs.readFileSync('script.js', 'utf8');
const serverSource = fs.readFileSync('server.js', 'utf8');
const viewerSource = fs.readFileSync('viewer.js', 'utf8');
const viewerLayoutStyles = fs.readFileSync('viewer-rwd.css', 'utf8');
const hostStyles = fs.readFileSync('livestream-platform.css', 'utf8');
const hostHtml = fs.readFileSync('livestream_platform.html', 'utf8');

assert.ok(
    source.includes('cohostRemoteMediaStream.addTrack(event.track)'),
    'cohost remote track should be stored'
);
assert.ok(
    source.includes("const VIEWER_SLOTS = ['audio', 'camera', 'screen', 'cohost-camera', 'cohost-screen']") &&
        source.includes("addMediaSlots(peerConnection, VIEWER_SLOTS, 'sendonly', getOutputTracks())"),
    'cohost and host tracks should be sent as separate viewer output tracks'
);
assert.ok(
    !source.includes('createCohostCompositeStream'),
    'canvas composition should be removed'
);
assert.ok(
    viewerSource.includes('remoteVideoTrackRoles[mid]') &&
        viewerSource.includes("['screen', 'cohost-screen'].includes(getTrackRole(track))") &&
        viewerSource.includes("'cohost-camera'"),
    'viewer should use signaled track roles instead of assuming remote contentHint values'
);
assert.ok(
    viewerSource.includes("streamVideo?.classList.toggle('screen-share-layout', Boolean(secondaryScreenTrack))") &&
        viewerSource.includes("streamVideo?.appendChild(pipVideo)") &&
        viewerSource.includes("'secondary-screen-video'") &&
        viewerSource.includes('camera-pip-video') &&
        viewerSource.includes("cameraPipStack.className = 'camera-pip-stack'") &&
        viewerSource.includes("'camera-pip-cohost'"),
    'viewer should separate the second shared screen from camera picture-in-picture tracks'
);
assert.ok(
    source.includes("const COHOST_SLOTS = ['audio', 'cohost-camera', 'cohost-screen']") &&
        source.includes("addMediaSlots(peerConnection, COHOST_SLOTS, 'sendrecv', getCohostOutputTracks())") &&
        source.includes('await claimCohostSlots(peerConnection)'),
    'cohost peer should receive the screen and camera tracks separately'
);
const cohostTrackSyncStart = source.indexOf('async function updateCohostPeerConnectionTracks()');
const cohostTrackSyncEnd = source.indexOf('\n}\n', cohostTrackSyncStart);
const cohostTrackSync = source.slice(cohostTrackSyncStart, cohostTrackSyncEnd);
assert.ok(
    cohostTrackSync.includes('await syncMediaSlots(peerConnection, getCohostOutputTracks())') &&
        !cohostTrackSync.includes('addTrack') &&
        !cohostTrackSync.includes('createLocalDescription'),
    'cohost senders should remain stable while sources are switched'
);
assert.ok(
    source.includes('cohostRemoteMediaStream.removeTrack(event.track)'),
    'ended cohost tracks should be removed from the viewer output'
);
assert.ok(
    source.includes('cohostRemoteVideoTrackId'),
    'cohost video track should be identified explicitly'
);
assert.ok(
    source.includes("roles[transceiver.mid] = transceiver.sender.track ? name : 'inactive'") &&
        source.includes('cohostRemoteVideoTrackRoleById.set(event.track.id, role)'),
    'viewer output tracks should have stable roles'
);
assert.ok(
    source.includes("const localScreenTrack = getLiveTrack(currentScreenStream, 'video')") &&
        source.includes('const mainTrack = localScreenTrack || localCameraTrack'),
    'cohost composite left side should use the host screen share explicitly'
);
assert.ok(
    source.includes('const cohostVideo = document.getElementById(\'cohostVideo\')') &&
        source.includes('cohostVideo.srcObject = new MediaStream(cohostPreviewTracks)'),
    'host preview should render the cohost in its dedicated right-side element'
);
assert.ok(
    source.includes("const cohostScreenTrack = getCohostVideoTrack('cohost-screen')") &&
        source.includes("const cohostCameraTrack = getCohostVideoTrack('cohost-camera')") &&
        source.includes('cohostVideo.srcObject = new MediaStream(cohostPreviewTracks)') &&
        source.includes('cohostPipVideo.srcObject = new MediaStream([cohostCameraTrack])') &&
        source.includes('cohostScreenTrack && cohostCameraTrack') &&
        hostHtml.includes('id="cohostPipVideo"') &&
        hostStyles.includes('.cohost-camera-pip-wrapper') &&
        hostStyles.includes('.video-container.cohost-active #localPipWrapper'),
    'host preview should show both cohost screen and camera with the local camera PiP'
);
assert.ok(
    source.includes('await transceiver.sender.replaceTrack(track)') &&
        !source.includes('needsRenegotiation'),
    'same-role track replacement should not force renegotiation'
);
assert.ok(
    source.includes("type: 'video_track_roles'") &&
        serverSource.includes("case 'video_track_roles'") &&
        serverSource.includes("case 'cohost_track_roles'") &&
        !source.includes('stream_track_reset'),
    'source changes should be signaled without resetting viewer peer connections'
);
assert.ok(
    viewerSource.includes("case 'video_track_roles'") &&
        viewerSource.includes('if (renderRemoteTracks) renderRemoteTracks()'),
    'viewer should rearrange its layout on the existing peer connection'
);
assert.ok(
    viewerSource.includes('mainStream.removeTrack(track)') &&
        viewerSource.includes('mainStream.addTrack(mainVideoTrack)'),
    'viewer should update the primary display track in place'
);
assert.ok(
    viewerSource.includes('streamVideo.style.aspectRatio = String(aspectRatio)') &&
        viewerSource.includes('--shared-screen-aspect-ratio') &&
        viewerSource.includes('--shared-screen-layout-aspect-ratio') &&
        viewerSource.includes('String(aspectRatio * 2)') &&
        viewerSource.includes('remoteVideo.style.aspectRatio = String(aspectRatio)'),
    'viewer should size both screen tiles from the left screen track aspect ratio'
);
assert.ok(
    viewerSource.includes("'camera-pip'") &&
        viewerSource.includes('cameraTracks.shift()'),
    'viewer should identify the camera picture-in-picture by role'
);
assert.ok(
    source.includes('videoTrackRoles: getVideoTrackRoles(peerConnection)') &&
        viewerSource.includes('remoteVideoTrackRoles = data.videoTrackRoles || {}'),
    'video track roles should be sent with offers because contentHint is not signaled by WebRTC'
);
assert.ok(
    source.includes("'cohost-camera': isVideoEnabled ? getEffectiveCameraVideoTrack() : null") &&
        source.includes('if (localScreenTrack && localCameraTrack)'),
    'camera should remain available in cohost mode while screen sharing'
);
assert.ok(
    viewerSource.includes('additionalVideoElementsByTrackId.get(track.id)') &&
        viewerSource.includes('extraVideo.srcObject = new MediaStream([track])') &&
        viewerSource.includes('cameraPipStack.appendChild(extraVideo)'),
    'viewer should render additional cohost and camera tracks alongside the primary and secondary feeds'
);
assert.ok(
    viewerLayoutStyles.includes('grid-template-columns: repeat(2, minmax(0, 1fr)) !important') &&
        viewerLayoutStyles.includes('grid-template-rows: auto !important') &&
        viewerLayoutStyles.includes('.stream-video.live.screen-share-layout #remoteVideo {\n    grid-column: 1 !important;') &&
        viewerLayoutStyles.includes('.stream-video.live.screen-share-layout .additional-stream-video.secondary-screen-video {\n    grid-column: 2 !important;') &&
        viewerLayoutStyles.includes('.screen-share-layout #pipVideo.secondary-screen-video') &&
        viewerLayoutStyles.includes('.screen-share-layout .additional-stream-video.secondary-screen-video') &&
        viewerLayoutStyles.includes('aspect-ratio: 16 / 9 !important') &&
        viewerLayoutStyles.includes('min-height: 0 !important;\n    max-height: none !important;\n    aspect-ratio: 16 / 9 !important;') &&
        viewerLayoutStyles.includes('object-fit: contain !important') &&
        !viewerLayoutStyles.includes('.stream-video.live.screen-share-layout #pipVideo.secondary-screen-video,\n.stream-video.live.screen-share-layout .additional-stream-video.secondary-screen-video {\n    height: 100% !important;') &&
        viewerLayoutStyles.includes('width: clamp(96px, 14%, 220px) !important') &&
        viewerLayoutStyles.includes('aspect-ratio: 4 / 3 !important') &&
        viewerLayoutStyles.includes('aspect-ratio: auto !important') &&
        viewerLayoutStyles.includes('.camera-pip-stack') &&
        viewerLayoutStyles.includes('.screen-share-layout .camera-pip-host') &&
        viewerLayoutStyles.includes('.screen-share-layout .camera-pip-cohost') &&
        viewerLayoutStyles.includes('@media (max-width: 768px)'),
    'viewer layout should match the host two-screen layout and preserve camera PiP placement'
);

console.log('cohost viewer output tests passed');
