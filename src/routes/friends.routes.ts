import { Router } from 'express';
import {
  searchUserByHandle,
  sendFriendRequest,
  getFriendRequests,
  respondToFriendRequest,
  getFriendsList,
  connectViaSecretInvite,
  autoConnectOnDownload,
  removeFriend,
} from '../controllers/friends.controller';

const router = Router();

// Search user by handle
router.get('/search', searchUserByHandle);

// Send friend request
router.post('/request', sendFriendRequest);

// Get pending incoming and outgoing requests
router.get('/requests', getFriendRequests);

// Respond to friend request (accept / decline)
router.post('/respond', respondToFriendRequest);

// Get accepted real friends list
router.get('/list', getFriendsList);

// Remove / Unfriend (Bilateral deletion from both users' friends lists)
router.post('/remove', removeFriend);
router.delete('/remove', removeFriend);

// Connect via Secret Invite Link (Instant mutual connection)
router.post('/secret-invite-connect', connectViaSecretInvite);

// Auto-connect on app launch after downloading via invite link
router.get('/auto-connect-download', autoConnectOnDownload);

export default router;
