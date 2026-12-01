import { Router } from 'express';
import {
  googleFederatedAuth,
  getProfile,
  updateProfile,
  syncProSubscription,
  deleteAccount,
  registerFcmToken,
} from '../controllers/auth.controller';
import { authenticateToken } from '../middlewares/auth.middleware';

const router = Router();

router.post('/google', googleFederatedAuth);
router.post('/fcm-token', registerFcmToken);
router.get('/profile', authenticateToken, getProfile);
router.post('/profile', authenticateToken, updateProfile);
router.put('/profile', authenticateToken, updateProfile);
router.post('/pro-subscription', syncProSubscription);
router.post('/delete-account', deleteAccount);
router.delete('/account', deleteAccount);

export default router;
